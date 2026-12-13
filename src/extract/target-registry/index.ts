import { type Edge, edgeSchema, type Node, nodeSchema } from '../../shared/contracts.ts'
import { fileNodeId } from '../../shared/ids.ts'
import { TARGET_REPOSITORY } from '../../shared/repos.ts'
import type { Relation } from '../../shared/vocab.ts'
import type { Extractor } from '../extractor.ts'
import { type ChannelFact, collect, type Facts, type PreloadFact } from './facts/index.ts'
import type { TargetRegistryInput, TargetRegistryIssue, TargetRegistryOutput } from './types.ts'

export type { TargetRegistryInput, TargetRegistryIssue, TargetRegistryOutput } from './types.ts'

/** The extractor's identity, ready for registration into the build. */
export const name = 'target-registry'
export const repo = TARGET_REPOSITORY
export const kind = 'registry'

const EXTRACTOR = name
const REGISTRY_KINDS = ['IpcChannel', 'DbTable', 'Setting', 'Screen', 'Action'] as const

interface Graph {
  nodes: Map<string, Node>
  edges: Map<string, Edge>
}

const nodeId = (repository: string, nodeKind: string, key: string): string =>
  `${repository}:${nodeKind}/${key}`

/** JSON with object keys sorted, so two facts compare by content, not key order. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableStringify(child)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Keep a valid, non-conflicting node; an invalid or disagreeing fact is an issue. */
function emitNode(graph: Graph, node: Node, issues: TargetRegistryIssue[]): void {
  const parsed = nodeSchema.safeParse(node)
  if (!parsed.success) {
    issues.push({
      path: node.file ?? '.',
      ...(node.line === undefined ? {} : { line: node.line }),
      message: `invalid node ${node.id}: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
    })
    return
  }
  const existing = graph.nodes.get(node.id)
  if (existing === undefined) {
    graph.nodes.set(node.id, node)
    return
  }
  if (stableStringify(existing) !== stableStringify(node)) {
    issues.push({
      path: node.file ?? '.',
      ...(node.line === undefined ? {} : { line: node.line }),
      message: `conflicting node ${node.id}`,
    })
  }
}

/** Keep a valid edge, merging the evidence of repeated facts with the same id. */
function emitEdge(graph: Graph, edge: Edge, issues: TargetRegistryIssue[]): void {
  const parsed = edgeSchema.safeParse(edge)
  if (!parsed.success) {
    issues.push({
      path: '.',
      message: `invalid edge ${edge.id}: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
    })
    return
  }
  const existing = graph.edges.get(edge.id)
  if (existing === undefined) {
    graph.edges.set(edge.id, edge)
    return
  }
  const evidence = [...new Set([...(existing.evidence ?? []), ...(edge.evidence ?? [])])].sort()
  graph.edges.set(edge.id, { ...existing, evidence })
}

/** A fact's citation: its export-relative path and line. */
function citation(file: string, line?: number): string {
  return line === undefined ? file : `${file}:${line}`
}

function addEdge(
  graph: Graph,
  issues: TargetRegistryIssue[],
  source: string,
  relation: Relation,
  target: string,
  evidence: string,
): void {
  const id = `${source}|${relation}|${target}`
  emitEdge(
    graph,
    { id, source, target, relation, props: {}, provenance: 'parsed', evidence: [evidence] },
    issues,
  )
}

function countSummary(
  nodes: Node[],
  edges: Edge[],
  issues: TargetRegistryIssue[],
): Record<string, number> {
  const summary: Record<string, number> = {}
  for (const registryKind of REGISTRY_KINDS) {
    summary[registryKind] = nodes.filter((node) => node.kind === registryKind).length
  }
  summary.nodes = nodes.length
  summary.edges = edges.length
  summary.issues = issues.length
  return summary
}

/** The first channel per IPC_CHANNELS key. */
function indexChannels(facts: Facts): Map<string, ChannelFact> {
  const byKey = new Map<string, ChannelFact>()
  for (const channel of facts.channels) {
    if (!byKey.has(channel.key)) byKey.set(channel.key, channel)
  }
  return byKey
}

/**
 * The one API name the preload exposes. Zero or several names is an issue,
 * never a guess; with no preload at all there is nothing to attribute.
 */
function resolveApiName(facts: Facts, issues: TargetRegistryIssue[]): string | null {
  const names = [...new Set(facts.preloadApiNames.map((entry) => entry.name))]
  if (names.length === 1) return names[0] ?? null
  if (facts.preload.length === 0) return null
  const where = facts.preloadApiNames[0] ?? facts.preload[0]
  if (where === undefined) return null
  issues.push({
    path: where.file,
    ...(where.line === undefined ? {} : { line: where.line }),
    message:
      names.length === 0
        ? 'preload exposes no API name'
        : `preload exposes more than one API name: ${names.join(', ')}`,
  })
  return null
}

interface PreloadMaps {
  /** The first preload mapping per IPC_CHANNELS key. */
  preloadByChannelKey: Map<string, PreloadFact>
  /** The channel each exposed method invokes. */
  channelByMethod: Map<string, string>
}

function preloadMaps(
  facts: Facts,
  channelByKey: Map<string, ChannelFact>,
  apiName: string | null,
  issues: TargetRegistryIssue[],
): PreloadMaps {
  const preloadByChannelKey = new Map<string, PreloadFact>()
  const channelByMethod = new Map<string, string>()
  for (const mapping of facts.preload) {
    const channel = channelByKey.get(mapping.channelKey)
    if (!channel) {
      issues.push({
        path: mapping.file,
        ...(mapping.line === undefined ? {} : { line: mapping.line }),
        message: `preload method ${apiName ?? 'desk'}.${mapping.method} maps to unknown channel key ${mapping.channelKey}`,
      })
      continue
    }
    if (!preloadByChannelKey.has(mapping.channelKey)) {
      preloadByChannelKey.set(mapping.channelKey, mapping)
    }
    if (!channelByMethod.has(mapping.method)) channelByMethod.set(mapping.method, channel.channel)
  }
  return { preloadByChannelKey, channelByMethod }
}

function emitChannelNodes(
  graph: Graph,
  channelByKey: Map<string, ChannelFact>,
  preloadByChannelKey: Map<string, PreloadFact>,
  apiName: string | null,
  issues: TargetRegistryIssue[],
  repository: string,
): void {
  for (const channel of channelByKey.values()) {
    const id = nodeId(repository, 'IpcChannel', channel.channel)
    const preload = preloadByChannelKey.get(channel.key)
    emitNode(
      graph,
      {
        id,
        repo: repository,
        kind: 'IpcChannel',
        label: channel.channel,
        file: channel.file,
        ...(channel.line === undefined ? {} : { line: channel.line }),
        props: {
          key: channel.key,
          channel: channel.channel,
          ...(preload === undefined
            ? {}
            : {
                preload: {
                  ...(apiName === null ? {} : { api: apiName }),
                  method: preload.method,
                  direction: preload.direction,
                  file: preload.file,
                  ...(preload.line === undefined ? {} : { line: preload.line }),
                },
              }),
        },
        provenance: 'parsed',
        extractor: EXTRACTOR,
      },
      issues,
    )
  }
}

/**
 * Emit the IpcChannel nodes with their preload exposure, and return the
 * channel each exposed method invokes.
 */
function emitChannels(
  graph: Graph,
  facts: Facts,
  channelByKey: Map<string, ChannelFact>,
  apiName: string | null,
  issues: TargetRegistryIssue[],
  repository: string,
): Map<string, string> {
  const maps = preloadMaps(facts, channelByKey, apiName, issues)
  emitChannelNodes(graph, channelByKey, maps.preloadByChannelKey, apiName, issues, repository)
  return maps.channelByMethod
}

function emitSettings(
  graph: Graph,
  facts: Facts,
  issues: TargetRegistryIssue[],
  repository: string,
): void {
  const inEffectKeys = new Set(facts.settingsInEffect.map((entry) => entry.key))
  const definedSettings = new Set(facts.settings.map((setting) => setting.key))
  for (const entry of facts.settingsInEffect) {
    if (definedSettings.has(entry.key)) continue
    issues.push({
      path: entry.file,
      ...(entry.line === undefined ? {} : { line: entry.line }),
      message: `setting ${entry.key} is in effect but not defined`,
    })
  }
  for (const setting of facts.settings) {
    const id = nodeId(repository, 'Setting', setting.key)
    emitNode(
      graph,
      {
        id,
        repo: repository,
        kind: 'Setting',
        label: setting.key,
        file: setting.file,
        ...(setting.line === undefined ? {} : { line: setting.line }),
        props: {
          kind: setting.kind,
          defaultValue: setting.defaultValue,
          ...(setting.options === undefined ? {} : { options: setting.options }),
          ...(setting.secretName === undefined ? {} : { secretName: setting.secretName }),
          inEffect: inEffectKeys.has(setting.key),
        },
        provenance: 'parsed',
        extractor: EXTRACTOR,
      },
      issues,
    )
    addEdge(
      graph,
      issues,
      fileNodeId(repository, setting.file),
      'contains',
      id,
      citation(setting.file, setting.line),
    )
  }
}

function emitScreens(
  graph: Graph,
  facts: Facts,
  issues: TargetRegistryIssue[],
  repository: string,
): void {
  for (const screen of facts.screens) {
    emitNode(
      graph,
      {
        id: nodeId(repository, 'Screen', screen.key),
        repo: repository,
        kind: 'Screen',
        label: screen.label,
        file: screen.file,
        ...(screen.line === undefined ? {} : { line: screen.line }),
        props: { ...(screen.hint === undefined ? {} : { hint: screen.hint }), order: screen.order },
        provenance: 'parsed',
        extractor: EXTRACTOR,
      },
      issues,
    )
  }
}

function emitTables(
  graph: Graph,
  facts: Facts,
  issues: TargetRegistryIssue[],
  repository: string,
): void {
  for (const table of facts.tables) {
    emitNode(
      graph,
      {
        id: nodeId(repository, 'DbTable', table.name),
        repo: repository,
        kind: 'DbTable',
        label: table.name,
        file: table.file,
        ...(table.line === undefined ? {} : { line: table.line }),
        props: { columns: table.columns },
        provenance: 'parsed',
        extractor: EXTRACTOR,
      },
      issues,
    )
  }
}

function emitHandlers(
  graph: Graph,
  facts: Facts,
  channelByKey: Map<string, ChannelFact>,
  issues: TargetRegistryIssue[],
  repository: string,
): void {
  for (const handler of facts.handlers) {
    const channel = channelByKey.get(handler.channelKey)
    if (!channel) {
      issues.push({
        path: handler.file,
        ...(handler.line === undefined ? {} : { line: handler.line }),
        message: `handler registers unknown channel key ${handler.channelKey}`,
      })
      continue
    }
    const id = nodeId(repository, 'Action', `handler/${channel.channel}`)
    emitNode(
      graph,
      {
        id,
        repo: repository,
        kind: 'Action',
        label: `${handler.method} ${channel.channel}`,
        file: handler.file,
        ...(handler.line === undefined ? {} : { line: handler.line }),
        props: { channel: channel.channel, method: handler.method, role: 'handler' },
        provenance: 'parsed',
        extractor: EXTRACTOR,
      },
      issues,
    )
    addEdge(
      graph,
      issues,
      nodeId(repository, 'IpcChannel', channel.channel),
      'handles',
      id,
      citation(handler.file, handler.line),
    )
  }
}

function isTestFile(file: string): boolean {
  return /(^|\/)(e2e|__tests__)\//.test(file) || /\.(test|spec)\./.test(file)
}

/** The view an `else` branch belongs to: an explicit branch's view, or the rendered component's name. */
function fallbackView(
  elements: string[],
  elementView: Map<string, string>,
  screenKeys: Set<string>,
): string | null {
  for (const element of elements) {
    const explicit = elementView.get(element)
    if (explicit !== undefined) return explicit
  }
  const first = elements.find((element) => /^[A-Z]/.test(element))
  if (first === undefined) return null
  const normalized = first.replace(/View$/, '').toLowerCase()
  return screenKeys.has(normalized) ? normalized : null
}

/** Component name to the file that declares it, preferring a non-test file. */
function componentFileMap(facts: Facts): Map<string, string> {
  const componentFile = new Map<string, string>()
  for (const component of facts.components) {
    const existing = componentFile.get(component.name)
    if (existing === undefined || (isTestFile(existing) && !isTestFile(component.file))) {
      componentFile.set(component.name, component.file)
    }
  }
  return componentFile
}

/** Element name to the view an explicit branch renders it for. */
function elementViewMap(facts: Facts, screenKeys: Set<string>): Map<string, string> {
  const elementView = new Map<string, string>()
  for (const entry of facts.paths) {
    if (entry.view === null || !screenKeys.has(entry.view)) continue
    for (const element of entry.elements) {
      if (!elementView.has(element)) elementView.set(element, entry.view)
    }
  }
  return elementView
}

function emitViewAction(
  graph: Graph,
  entry: Facts['paths'][number],
  view: string,
  issues: TargetRegistryIssue[],
  repository: string,
): void {
  const id = nodeId(repository, 'Action', `view/${view}`)
  emitNode(
    graph,
    {
      id,
      repo: repository,
      kind: 'Action',
      label: entry.predicate,
      file: entry.file,
      ...(entry.line === undefined ? {} : { line: entry.line }),
      props: { predicate: entry.predicate, role: 'view-predicate' },
      provenance: 'parsed',
      extractor: EXTRACTOR,
    },
    issues,
  )
  addEdge(
    graph,
    issues,
    id,
    'triggers',
    nodeId(repository, 'Screen', view),
    citation(entry.file, entry.line),
  )
}

function emitScreenChannelEdges(
  graph: Graph,
  entry: Facts['paths'][number],
  view: string | null,
  componentFile: Map<string, string>,
  callSites: Facts['callSites'],
  apiName: string | null,
  channelByMethod: Map<string, string>,
  issues: TargetRegistryIssue[],
  repository: string,
): void {
  for (const element of entry.elements) {
    const file = componentFile.get(element)
    if (file === undefined) {
      if (/^[A-Z]/.test(element)) {
        issues.push({
          path: entry.file,
          ...(entry.line === undefined ? {} : { line: entry.line }),
          message: `no component file for ${element}`,
        })
      }
      continue
    }
    if (view === null) continue
    for (const call of callSites) {
      if (apiName === null || call.api !== apiName) continue
      if (call.file !== file) continue
      const channel = channelByMethod.get(call.method)
      if (channel === undefined) continue
      addEdge(
        graph,
        issues,
        nodeId(repository, 'Screen', view),
        'invokes',
        nodeId(repository, 'IpcChannel', channel),
        citation(call.file, call.line),
      )
    }
  }
}

function emitViewPaths(
  graph: Graph,
  facts: Facts,
  calls: ResolvedCall[],
  apiName: string | null,
  channelByMethod: Map<string, string>,
  issues: TargetRegistryIssue[],
  repository: string,
): void {
  const screenKeys = new Set(facts.screens.map((screen) => screen.key))
  const componentFile = componentFileMap(facts)
  const elementView = elementViewMap(facts, screenKeys)
  for (const entry of facts.paths) {
    if (facts.viewsFile !== undefined && entry.file !== facts.viewsFile) continue
    if (entry.identifier === undefined || !facts.viewSelectorNames.includes(entry.identifier)) {
      continue
    }
    const derived = entry.view ?? fallbackView(entry.elements, elementView, screenKeys)
    const view = derived !== null && screenKeys.has(derived) ? derived : null
    if (view !== null) emitViewAction(graph, entry, view, issues, repository)
    emitScreenChannelEdges(
      graph,
      entry,
      view,
      componentFile,
      calls,
      apiName,
      channelByMethod,
      issues,
      repository,
    )
  }
}

interface ResolvedCall {
  api: string
  method: string
  file: string
  line: number
}

const aliasKey = (file: string, name: string): string => `${file}\0${name}`

/** The API each one-level alias stands for; an alias of an alias is an issue. */
function resolveAliases(facts: Facts, issues: TargetRegistryIssue[]): Map<string, string> {
  const aliasApi = new Map<string, string>()
  for (const alias of facts.aliases) {
    if (alias.api !== undefined) {
      const key = aliasKey(alias.file, alias.name)
      if (!aliasApi.has(key)) aliasApi.set(key, alias.api)
      continue
    }
    if (alias.from === undefined) continue
    issues.push({
      path: alias.file,
      ...(alias.line === undefined ? {} : { line: alias.line }),
      message: `cannot follow alias ${alias.name} = ${alias.from}`,
    })
  }
  return aliasApi
}

function resolvedCalls(facts: Facts, aliasApi: Map<string, string>): ResolvedCall[] {
  const calls: ResolvedCall[] = [...facts.callSites]
  for (const call of facts.aliasedCalls) {
    const api = aliasApi.get(aliasKey(call.file, call.alias))
    if (api === undefined) continue
    calls.push({ api, method: call.method, file: call.file, line: call.line })
  }
  return calls
}

function emitCallSites(
  graph: Graph,
  calls: ResolvedCall[],
  apiName: string | null,
  channelByMethod: Map<string, string>,
  issues: TargetRegistryIssue[],
  repository: string,
): void {
  for (const call of calls) {
    if (apiName === null || call.api !== apiName) continue
    const channel = channelByMethod.get(call.method)
    if (channel === undefined) {
      issues.push({
        path: call.file,
        line: call.line,
        message: `call site uses unknown preload method ${call.api}.${call.method}`,
      })
      continue
    }
    const id = nodeId(
      repository,
      'Action',
      `call/${call.api}.${call.method}@${call.file}:${call.line}`,
    )
    emitNode(
      graph,
      {
        id,
        repo: repository,
        kind: 'Action',
        label: `${call.api}.${call.method}()`,
        file: call.file,
        line: call.line,
        props: { api: call.api, method: call.method, role: 'call-site' },
        provenance: 'parsed',
        extractor: EXTRACTOR,
      },
      issues,
    )
    addEdge(
      graph,
      issues,
      id,
      'invokes',
      nodeId(repository, 'IpcChannel', channel),
      citation(call.file, call.line),
    )
  }
}

/**
 * Read the target repository's registries from a pinned export and emit the graph facts
 * they declare. Every fact is `parsed` with a citation. One unreadable file
 * becomes an issue; it never aborts the rest of the export.
 */
export async function run(input: TargetRegistryInput): Promise<TargetRegistryOutput> {
  const repository = input.targetName ?? repo
  const issues: TargetRegistryIssue[] = []
  const { facts } = collect(input.exportDir, issues)
  const graph: Graph = { nodes: new Map(), edges: new Map() }
  const channelByKey = indexChannels(facts)
  const apiName = resolveApiName(facts, issues)
  const calls = resolvedCalls(facts, resolveAliases(facts, issues))
  const channelByMethod = emitChannels(graph, facts, channelByKey, apiName, issues, repository)
  emitSettings(graph, facts, issues, repository)
  emitScreens(graph, facts, issues, repository)
  emitTables(graph, facts, issues, repository)
  emitHandlers(graph, facts, channelByKey, issues, repository)
  emitViewPaths(graph, facts, calls, apiName, channelByMethod, issues, repository)
  emitCallSites(graph, calls, apiName, channelByMethod, issues, repository)

  const nodeList = [...graph.nodes.values()].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )
  const edgeList = [...graph.edges.values()].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )
  return {
    nodes: nodeList,
    edges: edgeList,
    issues,
    summary: countSummary(nodeList, edgeList, issues),
  }
}

/** The extractor for one settings-named target repository. */
export function createTargetRegistryExtractor(repository: string): Extractor {
  return {
    name,
    repo: repository,
    kind,
    run: (input) => run({ ...input, targetName: repository }),
  }
}

/** The registered extractor for the built-in pair. */
export const targetRegistry: Extractor = createTargetRegistryExtractor(repo)
