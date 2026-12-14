import type { Edge, Node } from '../shared/contracts.ts'
import { fileNodeId } from '../shared/ids.ts'
import type { JsonObject } from '../shared/json.ts'

/** The extractor identity the tier pass records on every Capability node it adds. Edges carry no extractor field in the shared contract, so tier edges are identified by their tier props instead. */
export const TIER_MAPS_EXTRACTOR = 'tier-maps'

export interface TierMapsInput {
  nodes: readonly Node[]
  edges: readonly Edge[]
  sourceRepo: string
  targetRepo: string
}

export interface TierMapsResult {
  nodes: Node[]
  edges: Edge[]
  /** Counts of what the pass added and classified, for the build report. */
  summary: Record<string, number>
}

type Tier2Kind = 'function' | 'class' | 'unknown'

/**
 * Classify one substrate code node from its label alone: the substrate marks
 * a callable by the `()` its label carries, and a class by a bare PascalCase
 * name. Anything else is honestly `unknown`; the pass never guesses a kind
 * it cannot show.
 */
function tier2KindOf(node: Node): Tier2Kind {
  if (node.kind !== 'Symbol' && node.kind !== 'Module') return 'unknown'
  if (node.label.endsWith('()')) return 'function'
  if (/^[A-Z][A-Za-z0-9_]*$/.test(node.label)) return 'class'
  return 'unknown'
}

function citationOf(node: Node): string {
  if (node.file === undefined) return node.id
  return node.line === undefined
    ? `${node.repo}:${node.file}`
    : `${node.repo}:${node.file}:${node.line}`
}

/** A key segment the id grammar accepts: whitespace runs become dashes. */
function segmentKey(value: string): string {
  return value.trim().replace(/\s+/g, '-')
}

interface CapabilityGroup {
  id: string
  repo: string
  section: string
  subsection?: string
  unknown: boolean
  firstScreen: Node
}

/** The section a screen belongs to, from its href segments or its view key. */
function sectionOf(screen: Node): {
  section: string
  subsection?: string
  unknown: boolean
} {
  const href = screen.props.href
  if (typeof href === 'string') {
    const segments = href.split('/').filter((segment) => segment !== '')
    if (segments.length === 0) return { section: 'unknown', unknown: true }
    const section = segmentKey(segments[0] ?? '')
    // A segment of only whitespace sanitizes to nothing, which would leave
    // the capability id with an empty key: treat it as no section at all.
    if (section === '') return { section: 'unknown', unknown: true }
    const second = segments[1]
    const subsection = second === undefined ? '' : segmentKey(second)
    return {
      section,
      ...(subsection === '' ? {} : { subsection }),
      unknown: false,
    }
  }
  const local = screen.id.slice(screen.id.indexOf(':') + 1)
  const key = local.startsWith('Screen/') ? local.slice('Screen/'.length) : local
  const segments = key.split('/').filter((segment) => segment !== '')
  if (segments.length === 0) return { section: 'unknown', unknown: true }
  return { section: segmentKey(segments[0] ?? ''), unknown: false }
}

function titleOf(section: string): string {
  return section === 'unknown' ? 'Unknown section' : section.replace(/-/g, ' ')
}

/**
 * Put Tier 0, Tier 1 and Tier 2 into a combined graph deterministically.
 *
 * Tier 0 groups every Screen under Capability nodes keyed by the first href
 * segment (or the target view key): a section per first segment, a subsection
 * per second segment, and an `unknown` section for a screen with no segment
 * at all. A repository with no screens at all (a library, CLI or service)
 * therefore gets no Capability nodes: there is nothing to group, and the
 * Port map capabilities entry explains that expected state (ticket 169).
 * A source section traces to the target section of the same name
 * with `ports_to`; every other capability records `counterpart: unknown`
 * instead of a guessed link.
 *
 * Tier 1 adds only the component edges the extracted facts already imply: a
 * screen triggers each action its route triggers, and every Action,
 * IpcChannel, DbTable and Setting is contained by the File node of the file
 * its definition was read from, when that file is a node of the graph.
 *
 * Tier 2 classifies substrate Symbol and Module nodes as function, class or
 * unknown from their labels and keeps the substrate calls and inherits
 * edges that join them. It also pairs File nodes across the repositories
 * by equal repo-relative path, else by unique basename stem, tracing each
 * pair with `ports_to` at confidence 1 and recording the `counterpart`
 * prop on both File nodes. No new code parser is involved.
 *
 * The pass is idempotent: running it on its own output adds nothing.
 */
export function applyTierMaps(input: TierMapsInput): TierMapsResult {
  const byId = new Map<string, Node>()
  for (const node of input.nodes) byId.set(node.id, node)
  const edgeIds = new Set(input.edges.map((edge) => edge.id))
  const addedEdges: Edge[] = []
  const addEdge = (edge: Edge): void => {
    if (edgeIds.has(edge.id)) return
    edgeIds.add(edge.id)
    addedEdges.push(edge)
  }

  // Tier 2 classification rides on the existing substrate nodes.
  const tier2ById = new Map<string, Tier2Kind>()
  const annotated = input.nodes.map((node) => {
    if (node.kind !== 'Symbol' && node.kind !== 'Module') return node
    const kind = tier2KindOf(node)
    tier2ById.set(node.id, kind)
    if (node.props.tier2Kind === kind) return node
    return { ...node, props: { ...node.props, tier2Kind: kind } }
  })

  // Tier 0 capability groups, seeded from any capability nodes already present.
  const groups = new Map<string, CapabilityGroup>()
  const seedGroup = (node: Node): void => {
    const section = typeof node.props.section === 'string' ? node.props.section : ''
    const subsection = typeof node.props.subsection === 'string' ? node.props.subsection : undefined
    groups.set(node.id, {
      id: node.id,
      repo: node.repo,
      section,
      ...(subsection === undefined ? {} : { subsection }),
      unknown: node.props.unknown === true,
      firstScreen: node,
    })
  }
  for (const node of annotated) {
    if (node.kind === 'Capability') seedGroup(node)
  }
  const groupFor = (screen: Node): CapabilityGroup => {
    const part = sectionOf(screen)
    const sectionId = `${screen.repo}:Capability/${part.section}`
    let section = groups.get(sectionId)
    if (section === undefined) {
      section = {
        id: sectionId,
        repo: screen.repo,
        section: part.section,
        unknown: part.unknown,
        firstScreen: screen,
      }
      groups.set(sectionId, section)
    }
    if (part.subsection === undefined) return section
    const subId = `${sectionId}/${part.subsection}`
    let sub = groups.get(subId)
    if (sub === undefined) {
      sub = {
        id: subId,
        repo: screen.repo,
        section: part.section,
        subsection: part.subsection,
        unknown: false,
        firstScreen: screen,
      }
      groups.set(subId, sub)
    }
    return sub
  }

  const screens = annotated
    .filter((node) => node.kind === 'Screen')
    .sort((left, right) => (left.id < right.id ? -1 : 1))
  let tier0Edges = 0
  for (const screen of screens) {
    const group = groupFor(screen)
    if (group.subsection !== undefined) {
      const section = groups.get(`${screen.repo}:Capability/${group.section}`)
      if (section !== undefined) {
        const before = addedEdges.length
        addEdge({
          id: `${section.id}|contains|${group.id}`,
          source: section.id,
          target: group.id,
          relation: 'contains',
          props: { tier: 'tier0' },
          provenance: 'parsed',
          evidence: [citationOf(screen)],
        })
        if (addedEdges.length > before) tier0Edges += 1
      }
    }
    const before = addedEdges.length
    addEdge({
      id: `${group.id}|contains|${screen.id}`,
      source: group.id,
      target: screen.id,
      relation: 'contains',
      props: { tier: 'tier0' },
      provenance: 'parsed',
      evidence: [citationOf(screen)],
    })
    if (addedEdges.length > before) tier0Edges += 1
  }

  // Old to new trace: equal section names only, sections on both sides.
  const sectionsOf = (repo: string): CapabilityGroup[] =>
    [...groups.values()].filter(
      (group) => group.repo === repo && group.subsection === undefined && !group.unknown,
    )
  const counterpart = new Map<string, string>()
  for (const group of groups.values()) counterpart.set(group.id, 'unknown')
  const targetSections = sectionsOf(input.targetRepo)
  for (const source of sectionsOf(input.sourceRepo)) {
    const wanted = source.section.toLowerCase()
    const match = targetSections.find((target) => target.section.toLowerCase() === wanted)
    if (match === undefined) continue
    counterpart.set(source.id, match.id)
    counterpart.set(match.id, source.id)
    const before = addedEdges.length
    addEdge({
      id: `${source.id}|ports_to|${match.id}`,
      source: source.id,
      target: match.id,
      relation: 'ports_to',
      props: { tier: 'tier0' },
      provenance: 'parsed',
      // Equal section name on both sides (ticket #148 review): confidence 1
      // records the deterministic rule, not an estimate.
      confidence: 1,
      evidence: [citationOf(source.firstScreen), citationOf(match.firstScreen)],
    })
    if (addedEdges.length > before) tier0Edges += 1
  }

  const capabilityNodes: Node[] = []
  for (const group of [...groups.values()].sort((left, right) => (left.id < right.id ? -1 : 1))) {
    const existing = byId.get(group.id)
    const props: JsonObject = {
      tier: 'tier0',
      section: group.section,
      ...(group.subsection === undefined ? {} : { subsection: group.subsection }),
      ...(group.unknown ? { unknown: true } : {}),
      counterpart: counterpart.get(group.id) ?? 'unknown',
    }
    if (existing !== undefined) {
      const sameProps = JSON.stringify(existing.props) === JSON.stringify(props)
      if (!sameProps) capabilityNodes.push({ ...existing, props })
      continue
    }
    const first = group.firstScreen
    const label =
      group.subsection === undefined
        ? titleOf(group.section)
        : `${titleOf(group.section)} ${titleOf(group.subsection)}`
    capabilityNodes.push({
      id: group.id,
      repo: group.repo,
      kind: 'Capability',
      label,
      ...(first.file === undefined ? {} : { file: first.file }),
      ...(first.line === undefined ? {} : { line: first.line }),
      props,
      provenance: 'parsed',
      extractor: TIER_MAPS_EXTRACTOR,
    })
  }

  // Tier 1: screen to action through its route, component facts in their files.
  let tier1Edges = 0
  const renders = new Map<string, string[]>()
  const triggers = new Map<string, string[]>()
  for (const edge of input.edges) {
    if (edge.relation === 'renders') {
      renders.set(edge.source, [...(renders.get(edge.source) ?? []), edge.target])
    }
    if (edge.relation === 'triggers') {
      triggers.set(edge.source, [...(triggers.get(edge.source) ?? []), edge.target])
    }
  }
  for (const route of annotated) {
    if (route.kind !== 'Route') continue
    for (const screenId of renders.get(route.id) ?? []) {
      for (const actionId of triggers.get(route.id) ?? []) {
        const before = addedEdges.length
        addEdge({
          id: `${screenId}|triggers|${actionId}`,
          source: screenId,
          target: actionId,
          relation: 'triggers',
          props: { tier: 'tier1' },
          provenance: 'parsed',
          evidence: [citationOf(route)],
        })
        if (addedEdges.length > before) tier1Edges += 1
      }
    }
  }
  for (const node of annotated) {
    if (
      node.kind !== 'Action' &&
      node.kind !== 'DbTable' &&
      node.kind !== 'IpcChannel' &&
      node.kind !== 'Setting' &&
      node.kind !== 'Preference'
    ) {
      continue
    }
    if (node.file === undefined) continue
    const fileId = fileNodeId(node.repo, node.file)
    if (!byId.has(fileId)) continue
    const before = addedEdges.length
    addEdge({
      id: `${fileId}|contains|${node.id}`,
      source: fileId,
      target: node.id,
      relation: 'contains',
      props: { tier: 'tier1' },
      provenance: 'parsed',
      evidence: [citationOf(node)],
    })
    if (addedEdges.length > before) tier1Edges += 1
  }

  // Tier 2 file pairing (ticket #148): File nodes pair across the two
  // repositories by equal repo-relative path, else by equal basename stem
  // when that stem is unique on both sides. Pairs trace with `ports_to`
  // at confidence 1 (an exact-match rule) and each File node records the
  // pairing as its `counterpart` prop (`unknown` when unpaired), the same
  // shape Tier 0 and Tier 3 write. Linking reads these facts for items
  // and for Tier 2 symbol pairing. Idempotent: edges dedupe by id and the
  // props are recomputed identically on a second run.
  let tier2FilePairs = 0
  const fileCounterpart = new Map<string, string>()
  const sourceFiles = annotated
    .filter(
      (node) => node.kind === 'File' && node.repo === input.sourceRepo && node.file !== undefined,
    )
    .sort((a, b) => a.id.localeCompare(b.id))
  const targetFiles = annotated
    .filter(
      (node) => node.kind === 'File' && node.repo === input.targetRepo && node.file !== undefined,
    )
    .sort((a, b) => a.id.localeCompare(b.id))
  for (const file of [...sourceFiles, ...targetFiles]) fileCounterpart.set(file.id, 'unknown')
  const pairFiles = (source: Node, target: Node): void => {
    fileCounterpart.set(source.id, target.id)
    fileCounterpart.set(target.id, source.id)
    const before = addedEdges.length
    addEdge({
      id: `${source.id}|ports_to|${target.id}`,
      source: source.id,
      target: target.id,
      relation: 'ports_to',
      props: { tier: 'tier2' },
      provenance: 'parsed',
      confidence: 1,
      evidence: [citationOf(source), citationOf(target)],
    })
    if (addedEdges.length > before) tier2FilePairs += 1
  }
  const targetByPath = new Map<string, Node>()
  for (const file of targetFiles) {
    if (file.file !== undefined && !targetByPath.has(file.file)) targetByPath.set(file.file, file)
  }
  for (const source of sourceFiles) {
    const target = source.file === undefined ? undefined : targetByPath.get(source.file)
    if (target !== undefined) pairFiles(source, target)
  }
  const stemOf = (file: string): string => {
    const base = file.split('/').at(-1) ?? file
    const dot = base.lastIndexOf('.')
    return (dot > 0 ? base.slice(0, dot) : base).toLowerCase()
  }
  const unpairedByStem = (files: Node[]): Map<string, Node[]> => {
    const byStem = new Map<string, Node[]>()
    for (const file of files) {
      if (file.file === undefined || fileCounterpart.get(file.id) !== 'unknown') continue
      const stem = stemOf(file.file)
      byStem.set(stem, [...(byStem.get(stem) ?? []), file])
    }
    return byStem
  }
  const sourceStems = unpairedByStem(sourceFiles)
  const targetStems = unpairedByStem(targetFiles)
  for (const [stem, sources] of sourceStems) {
    const targets = targetStems.get(stem) ?? []
    if (sources.length === 1 && targets.length === 1) {
      pairFiles(sources[0] as Node, targets[0] as Node)
    }
  }
  const pairedNodes = annotated.map((node) => {
    const counterpart = fileCounterpart.get(node.id)
    if (counterpart === undefined || node.props.counterpart === counterpart) return node
    return { ...node, props: { ...node.props, counterpart } }
  })

  // Tier 2 counts over the edges the substrate already drew.
  let tier2Functions = 0
  let tier2Classes = 0
  let tier2Unknown = 0
  for (const kind of tier2ById.values()) {
    if (kind === 'function') tier2Functions += 1
    else if (kind === 'class') tier2Classes += 1
    else tier2Unknown += 1
  }
  let tier2FunctionCalls = 0
  let tier2ClassLinks = 0
  for (const edge of input.edges) {
    const from = tier2ById.get(edge.source)
    const to = tier2ById.get(edge.target)
    if (edge.relation === 'calls' && from === 'function' && to === 'function') {
      tier2FunctionCalls += 1
    }
    if (edge.relation === 'inherits' && from === 'class' && to === 'class') {
      tier2ClassLinks += 1
    }
  }

  const nodes = [
    ...pairedNodes.filter((node) => !capabilityNodes.some((cap) => cap.id === node.id)),
    ...capabilityNodes,
  ]
  const edges = [...input.edges, ...addedEdges]
  return {
    nodes,
    edges,
    summary: {
      tier0Capabilities: groups.size,
      tier0Edges,
      tier1Edges,
      tier2FilePairs,
      tier2Functions,
      tier2Classes,
      tier2Unknown,
      tier2FunctionCalls,
      tier2ClassLinks,
      nodes: capabilityNodes.length,
      edges: addedEdges.length,
    },
  }
}
