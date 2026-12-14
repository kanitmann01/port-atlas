import type { Edge, Node, PortLink } from '../../shared/contracts.ts'
import { PROOF_TIERS, type ProofTier } from '../../shared/vocab.ts'

/**
 * Automatic item-to-target candidate linking (ticket #148): a port item's
 * source nodes often already trace to target nodes through deterministic
 * extractor facts, and deriving those links by hand was the only reason a
 * mined or derived item's mapping slice had a target side at all.
 *
 * The facts read here are exactly the ones the deterministic extractors
 * write: a node's `counterpart` prop naming its cross-repository twin
 * (Tier 0 capabilities and Tier 2 file pairs in tiers.ts, Tier 3 data
 * points in tier3.ts), and outgoing `ports_to` edges from the source node
 * (the same passes write both for each matched pair, at confidence 1:
 * these pairings are exact-match rules, so confidence 1 is the recorded
 * fact, not an estimate). On top of the written facts, Tier 2 symbol
 * candidates are derived here, never by the extractor: a symbol pairs
 * with the equally folded label in the paired target file, only when the
 * folded label is unique on both sides across the whole loaded graph, so
 * generic names (`index`, `main`) defined in several files never pair.
 * A path-pairing fallback (ticket #177) covers source files no written
 * fact covers at all: a source file pairs with every cross-repository
 * file whose normalized repo-relative path matches (leading `src/`
 * segment dropped, basename extension dropped), represented by its File
 * node when the graph has one and otherwise its smallest node id. The
 * extractor's own file pairing (equal path, else unique stem) misses a
 * rebuilt target whose layout adds a `src/` prefix and whose every stem
 * exists twice (`.ts` source beside compiled `.js`), leaving the slice
 * with no target evidence at all; the fallback is deterministic,
 * reports every matching target file (twins stay ambiguous, never a
 * picked winner), and carries no confidence, because a path match is
 * navigation evidence, not an extractor-confirmed pair.
 *
 * Semantics, chosen for #148 and pinned by the planning, derivation and
 * mapping tests:
 *
 * - Planning (planMappingSlices) never persists anything. It unions the
 *   persisted `item.links` targets with every derived candidate for the
 *   slice content, and reports the candidates that are not already
 *   persisted on the slice as unconfirmed, each flagged ambiguous or not.
 * - Derivation (deriveMigrationUnit) persists only unambiguous candidates,
 *   as parsed links of parity `none` with no confirmation fields: the pair
 *   is a deterministic extractor fact, not an owner confirmation, and
 *   `confirmedAt`/`confirmedBy` stay reserved for an owner decision (no
 *   write path sets them for links, and the item PATCH is not widened to
 *   links by this ticket). Ambiguous candidates are never persisted
 *   silently; they surface in planning output for the owner to judge.
 * - A candidate is ambiguous when the facts do not single out one pair:
 *   one source node derives several targets, several source nodes claim
 *   the same target, or the target's own `counterpart` prop names a
 *   different source node (non-reciprocal).
 *
 * Links, persisted or reported, are navigation and provenance only: they
 * name where the counterpart was extracted. They never derive Done (the
 * status engine reads proof records for Done; a persisted auto-link
 * carries parity `none`, never `full`, and does not count as a reviewed
 * link for status rule 6, see engine.ts).
 *
 * Confirmation: there is no link-confirmation write path (the item PATCH
 * does not accept links). The confirmation surrogate for a candidate's
 * target is acceptance of the mapping proposal that names it as a
 * conformance target pointer: acceptance records that pointer on the
 * item's proof tiers for the owner to judge. Unconfirmed candidates stay
 * labelled unconfirmed until then.
 */

/** One deterministic source-to-target candidate for a port item. */
export interface AutoLinkCandidate {
  /** The item's source node the facts were read from. */
  sourceNodeId: string
  /** The cross-repository target node the facts name. */
  targetId: string
  /** Which deterministic facts support the pair, in read order. */
  via: readonly ('counterpart' | 'ports_to' | 'tier2-pairing' | 'path-pairing')[]
  /** The tier the supporting facts name, when they name a valid one. */
  tier?: ProofTier
  /** The matching edge confidence, when a supporting fact carries one. */
  confidence?: number
  /** True when the facts do not single out this pair (see the header). */
  ambiguous: boolean
  /** Why the pair is ambiguous; present only when `ambiguous` is true. */
  ambiguousReason?: string
}

function proofTierOf(value: unknown): ProofTier | undefined {
  return typeof value === 'string' && (PROOF_TIERS as readonly string[]).includes(value)
    ? (value as ProofTier)
    : undefined
}

type FactVia = AutoLinkCandidate['via'][number]

/**
 * The normalized repo-relative path a cross-language file pair compares
 * by (ticket #177): backslashes become slashes, a leading `./` and one
 * leading `src/` segment drop, and the basename extension drops, so
 * `internal/platform/identifier/id.go` and
 * `src/internal/platform/identifier/id.ts` compare equal while an
 * `index` file in two directories never does.
 */
export function normalizedPortPath(file: string): string {
  const parts = file
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .split('/')
    .filter((part) => part !== '' && part !== '.')
  if (parts[0] === 'src' && parts.length > 1) parts.shift()
  const lastIndex = parts.length - 1
  const last = parts[lastIndex] ?? ''
  const dot = last.lastIndexOf('.')
  if (dot > 0 && lastIndex >= 0) parts[lastIndex] = last.slice(0, dot)
  return parts.join('/')
}

interface CandidateFacts {
  via: Set<FactVia>
  tiers: Set<ProofTier>
  confidences: number[]
}

export interface DeriveAutoLinkCandidatesInput {
  sourceNodeIds: readonly string[]
  /** Nodes the facts are read from; targets absent here yield nothing. */
  nodes: readonly Node[]
  /**
   * A prebuilt id-to-node map for `nodes`, hoisted by the caller across
   * items (ticket #148 review): planning builds it once per run instead
   * of rescanning the whole build per item. The Tier 2 symbol index is
   * cached against this map's identity, so it too is built once.
   */
  nodesById?: ReadonlyMap<string, Node>
  /** Edges to read `ports_to` facts from (other relations are ignored). */
  edges: readonly Edge[]
  /** Targets already persisted on the item: excluded from the result. */
  persistedTargetIds?: readonly string[]
}

/** Fold a symbol label for Tier 2 pairing: drop a trailing `()`, lower-case, keep alphanumerics. */
function foldSymbolLabel(label: string): string {
  return label
    .trim()
    .replace(/\(\)$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

interface SymbolIndex {
  /** Folded label to nodes, per repository, over Symbol and Module nodes. */
  byRepoFolded: Map<string, Map<string, Node[]>>
  /** The File node for a repository-relative path, per repository. */
  fileByRepoPath: Map<string, Node>
  /** Every node carrying a file, per repository then normalized path (ticket #177). */
  byRepoNormPath: Map<string, Map<string, Node[]>>
}

const symbolIndexCache = new WeakMap<object, SymbolIndex>()

function symbolIndexFor(nodesById: ReadonlyMap<string, Node>): SymbolIndex {
  const cached = symbolIndexCache.get(nodesById)
  if (cached !== undefined) return cached
  const byRepoFolded = new Map<string, Map<string, Node[]>>()
  const fileByRepoPath = new Map<string, Node>()
  const byRepoNormPath = new Map<string, Map<string, Node[]>>()
  for (const node of nodesById.values()) {
    if (node.file !== undefined) {
      const byNorm = byRepoNormPath.get(node.repo) ?? new Map<string, Node[]>()
      const normKey = normalizedPortPath(node.file)
      byNorm.set(normKey, [...(byNorm.get(normKey) ?? []), node])
      byRepoNormPath.set(node.repo, byNorm)
    }
    if (node.kind === 'File' && node.file !== undefined) {
      const key = `${node.repo} ${node.file}`
      const existing = fileByRepoPath.get(key)
      if (existing === undefined || node.id < existing.id) fileByRepoPath.set(key, node)
    }
    if (node.kind !== 'Symbol' && node.kind !== 'Module') continue
    const folded = foldSymbolLabel(node.label)
    if (folded === '') continue
    const byFolded = byRepoFolded.get(node.repo) ?? new Map<string, Node[]>()
    byFolded.set(folded, [...(byFolded.get(folded) ?? []), node])
    byRepoFolded.set(node.repo, byFolded)
  }
  const index = { byRepoFolded, fileByRepoPath, byRepoNormPath }
  symbolIndexCache.set(nodesById, index)
  return index
}

/**
 * Derive the deterministic link candidates for one item's source nodes
 * from counterpart props and outgoing `ports_to` edges, in source then
 * target id order. A fact counts only when both endpoints are nodes in
 * `nodes` and the target sits in a different repository than the source:
 * a same-repository twin or a dangling id is never a candidate. Unknown
 * source ids yield nothing. Pure: reads no store and writes nothing.
 */
export function deriveAutoLinkCandidates(
  input: DeriveAutoLinkCandidatesInput,
): AutoLinkCandidate[] {
  const nodesById: ReadonlyMap<string, Node> =
    input.nodesById ??
    (() => {
      const built = new Map<string, Node>()
      for (const node of input.nodes) {
        if (!built.has(node.id)) built.set(node.id, node)
      }
      return built
    })()
  const factsByPair = new Map<
    string,
    { sourceId: string; targetId: string; facts: CandidateFacts }
  >()
  const addFact = (
    sourceId: string,
    targetId: string,
    via: FactVia,
    tier: ProofTier | undefined,
    confidence: number | undefined,
  ): void => {
    const key = `${sourceId} ${targetId}`
    const existing = factsByPair.get(key)
    const facts = existing?.facts ?? { via: new Set(), tiers: new Set(), confidences: [] }
    facts.via.add(via)
    if (tier !== undefined) facts.tiers.add(tier)
    if (confidence !== undefined) facts.confidences.push(confidence)
    factsByPair.set(key, { sourceId, targetId, facts })
  }

  const sourceIds = [...new Set(input.sourceNodeIds)]
  for (const sourceId of sourceIds) {
    const source = nodesById.get(sourceId)
    if (source === undefined) continue
    const counterpart = source.props.counterpart
    if (typeof counterpart === 'string' && counterpart !== 'unknown' && counterpart !== sourceId) {
      const target = nodesById.get(counterpart)
      if (target !== undefined && target.repo !== source.repo) {
        addFact(sourceId, counterpart, 'counterpart', proofTierOf(source.props.tier), undefined)
      }
    }
  }
  for (const edge of input.edges) {
    if (edge.relation !== 'ports_to') continue
    if (!sourceIds.includes(edge.source)) continue
    const source = nodesById.get(edge.source)
    const target = nodesById.get(edge.target)
    if (source === undefined || target === undefined || target.repo === source.repo) continue
    const confidence =
      typeof edge.confidence === 'number' && edge.confidence >= 0 && edge.confidence <= 1
        ? edge.confidence
        : undefined
    addFact(edge.source, edge.target, 'ports_to', proofTierOf(edge.props.tier), confidence)
  }

  // Tier 2 symbol pairing (ticket #148): a source Symbol or Module whose
  // file is paired with a target file (by the file node's counterpart
  // prop or a `ports_to` edge between the File nodes, both written by
  // the Tier 2 file pairing in tiers.ts) pairs with the target symbol of
  // the same folded label in that target file, only when the folded
  // label is unique on both sides across the loaded graph. Generic names
  // defined in several files fail the uniqueness rule and never pair.
  const symbolIndex = symbolIndexFor(nodesById)
  const pairedTargetFileFor = (sourceFileNode: Node): Node | null => {
    const counterpart = sourceFileNode.props.counterpart
    if (typeof counterpart === 'string' && counterpart !== 'unknown') {
      const target = nodesById.get(counterpart)
      if (target !== undefined && target.kind === 'File' && target.repo !== sourceFileNode.repo) {
        return target
      }
    }
    for (const edge of input.edges) {
      if (edge.relation !== 'ports_to' || edge.source !== sourceFileNode.id) continue
      const target = nodesById.get(edge.target)
      if (target !== undefined && target.kind === 'File' && target.repo !== sourceFileNode.repo) {
        return target
      }
    }
    return null
  }
  for (const sourceId of sourceIds) {
    const source = nodesById.get(sourceId)
    if (
      source === undefined ||
      (source.kind !== 'Symbol' && source.kind !== 'Module') ||
      source.file === undefined
    ) {
      continue
    }
    const sourceFileNode = symbolIndex.fileByRepoPath.get(`${source.repo} ${source.file}`)
    if (sourceFileNode === undefined) continue
    const targetFileNode = pairedTargetFileFor(sourceFileNode)
    if (targetFileNode?.file === undefined) continue
    const folded = foldSymbolLabel(source.label)
    if (folded === '') continue
    const sources = symbolIndex.byRepoFolded.get(source.repo)?.get(folded) ?? []
    if (sources.length !== 1) continue
    const targets = (symbolIndex.byRepoFolded.get(targetFileNode.repo)?.get(folded) ?? []).filter(
      (candidate) => candidate.file === targetFileNode.file,
    )
    const allTargets = symbolIndex.byRepoFolded.get(targetFileNode.repo)?.get(folded) ?? []
    if (targets.length !== 1 || allTargets.length !== 1) continue
    const target = targets[0] as Node
    addFact(source.id, target.id, 'tier2-pairing', 'tier2', 1)
  }

  // Path pairing (ticket #177): a cited source file no written fact and
  // no Tier 2 symbol pairing covers still pairs with every
  // cross-repository file at the same normalized path. The anchor is
  // the file's File node when the graph has one (smallest id otherwise,
  // so several cited symbols in one file claim the file once), and each
  // matching target file is represented by its File node when present,
  // else its smallest node id by (File kind first, then id). A file a
  // fact already covers is skipped: the fallback repairs an empty
  // target side, it never second-guesses a written pairing.
  const coveredFiles = new Set<string>()
  for (const pair of factsByPair.values()) {
    const coveredNode = nodesById.get(pair.sourceId)
    if (coveredNode?.file !== undefined) {
      coveredFiles.add(`${coveredNode.repo} ${coveredNode.file}`)
    }
  }
  const anchorByFile = new Map<string, { anchorId: string; repo: string; file: string }>()
  for (const sourceId of sourceIds) {
    const source = nodesById.get(sourceId)
    if (source === undefined || source.file === undefined) continue
    const key = `${source.repo} ${source.file}`
    if (coveredFiles.has(key)) continue
    const fileNode = symbolIndex.fileByRepoPath.get(key)
    const anchorId = fileNode?.id ?? sourceId
    const prior = anchorByFile.get(key)
    if (prior === undefined || anchorId < prior.anchorId) {
      anchorByFile.set(key, { anchorId, repo: source.repo, file: source.file })
    }
  }
  for (const { anchorId, repo, file } of anchorByFile.values()) {
    const normKey = normalizedPortPath(file)
    for (const [targetRepo, byNorm] of symbolIndex.byRepoNormPath) {
      if (targetRepo === repo) continue
      const repByFile = new Map<string, Node>()
      for (const node of byNorm.get(normKey) ?? []) {
        if (node.file === undefined) continue
        const current = repByFile.get(node.file)
        const rank = (candidate: Node): number => (candidate.kind === 'File' ? 0 : 1)
        if (
          current === undefined ||
          rank(node) < rank(current) ||
          (rank(node) === rank(current) && node.id < current.id)
        ) {
          repByFile.set(node.file, node)
        }
      }
      for (const rep of repByFile.values()) {
        addFact(anchorId, rep.id, 'path-pairing', 'tier2', undefined)
      }
    }
  }

  const targetsBySource = new Map<string, Set<string>>()
  const claimantsByTarget = new Map<string, Set<string>>()
  for (const pair of factsByPair.values()) {
    const targets = targetsBySource.get(pair.sourceId) ?? new Set<string>()
    targets.add(pair.targetId)
    targetsBySource.set(pair.sourceId, targets)
    const claimants = claimantsByTarget.get(pair.targetId) ?? new Set<string>()
    claimants.add(pair.sourceId)
    claimantsByTarget.set(pair.targetId, claimants)
  }

  const persisted = new Set(input.persistedTargetIds ?? [])
  const candidates: AutoLinkCandidate[] = []
  for (const pair of factsByPair.values()) {
    if (persisted.has(pair.targetId)) continue
    const target = nodesById.get(pair.targetId) as Node
    const targetCounterpart = target.props.counterpart
    const nonReciprocal =
      typeof targetCounterpart === 'string' &&
      targetCounterpart !== 'unknown' &&
      targetCounterpart !== pair.sourceId
    const multipleTargets = (targetsBySource.get(pair.sourceId)?.size ?? 0) > 1
    const multipleClaimants = (claimantsByTarget.get(pair.targetId)?.size ?? 0) > 1
    const ambiguous = multipleTargets || multipleClaimants || nonReciprocal
    const tiers = [...pair.facts.tiers].sort()
    const confidences = pair.facts.confidences
    candidates.push({
      sourceNodeId: pair.sourceId,
      targetId: pair.targetId,
      via: [...pair.facts.via],
      ...(tiers[0] === undefined ? {} : { tier: tiers[0] }),
      ...(confidences.length === 0 ? {} : { confidence: Math.max(...confidences) }),
      ambiguous,
      ...(ambiguous
        ? {
            ambiguousReason: multipleTargets
              ? 'one source node derives several targets'
              : multipleClaimants
                ? 'several source nodes claim the same target'
                : 'the target counterpart prop names a different source node',
          }
        : {}),
    })
  }
  candidates.sort(
    (a, b) => a.sourceNodeId.localeCompare(b.sourceNodeId) || a.targetId.localeCompare(b.targetId),
  )
  return candidates
}

/**
 * The persisted links for the unambiguous candidates among `candidates`,
 * deduped by target and sorted by target id. Parity `none` and no
 * confirmation fields, by the semantics in the header: a persisted
 * auto-link is a deterministic parsed fact, and it must never read as a
 * full port or an owner confirmation.
 */
export function persistedAutoLinks(candidates: readonly AutoLinkCandidate[]): PortLink[] {
  const byTarget = new Map<string, PortLink>()
  for (const candidate of candidates) {
    if (candidate.ambiguous || byTarget.has(candidate.targetId)) continue
    byTarget.set(candidate.targetId, {
      targetId: candidate.targetId,
      parity: 'none',
      provenance: 'parsed',
      ...(candidate.confidence === undefined ? {} : { confidence: candidate.confidence }),
    })
  }
  return [...byTarget.values()].sort((a, b) => a.targetId.localeCompare(b.targetId))
}

/**
 * Node kinds of the Tier 1 component layer, mirroring the Port map's tier
 * facts (server/resources/map.ts): a repository with none of these kinds
 * and no `tier1` props extracted no Tier 1 components at all. This kind
 * set is an approximation of tier1 presence: Tier 1 edges in tiers.ts
 * are anchored on screens and routes and contain Action, IpcChannel,
 * DbTable, Setting and Preference nodes by their files, so presence of
 * any of these kinds means the component layer was extracted; a
 * repository with only substrate code nodes has none of them.
 */
const TIER1_KINDS = new Set([
  'Screen',
  'Action',
  'Panel',
  'Tile',
  'Overlay',
  'Route',
  'IpcChannel',
  'DbTable',
  'Setting',
  'Preference',
])

/**
 * The proof tiers present in one or more repositories among `nodes`
 * (ticket #148): tiers the extractor produced at least one node of. Tier 0
 * by Capability nodes or a `tier0` prop, Tier 1 by component kinds or a
 * `tier1` prop, Tier 2 by Symbol or Module nodes (the tier2Kind carriers)
 * or a `tier2` prop, Tier 3 by DataPoint nodes or a `tier3` prop. A purely
 * library or CLI repository has no Tier 0 capabilities and no Tier 1
 * components; those tiers are unavailable there, which is not the same as
 * present-but-missing. Reads only the nodes already loaded by the caller.
 */
export function tiersPresentForRepos(
  nodes: readonly Node[],
  repos: ReadonlySet<string>,
): ProofTier[] {
  const present = new Set<ProofTier>()
  for (const node of nodes) {
    if (!repos.has(node.repo)) continue
    if (node.kind === 'Capability' || node.props.tier === 'tier0') present.add('tier0')
    if (TIER1_KINDS.has(node.kind) || node.props.tier === 'tier1') present.add('tier1')
    if (
      node.kind === 'Symbol' ||
      node.kind === 'Module' ||
      node.props.tier === 'tier2' ||
      typeof node.props.tier2Kind === 'string'
    ) {
      present.add('tier2')
    }
    if (node.kind === 'DataPoint' || node.props.tier === 'tier3') present.add('tier3')
  }
  return PROOF_TIERS.filter((tier) => present.has(tier))
}
