import type { Edge, Node } from '../../shared/contracts.ts'
import type { Relation } from '../../shared/vocab.ts'
import { type ChannelFact, collect } from './facts.ts'
import type { TargetRegistryInput, TargetRegistryIssue, TargetRegistryOutput } from './types.ts'

export type { TargetRegistryInput, TargetRegistryIssue, TargetRegistryOutput } from './types.ts'

const EXTRACTOR = 'target-registry'
const REGISTRY_KINDS = [
  'IpcChannel',
  'DbTable',
  'Setting',
  'Screen',
  'Action',
  'Capability',
] as const

function countSummary(
  nodes: Node[],
  edges: Edge[],
  issues: TargetRegistryIssue[],
): Record<string, number> {
  const summary: Record<string, number> = {}
  for (const kind of REGISTRY_KINDS) {
    summary[kind] = nodes.filter((node) => node.kind === kind).length
  }
  summary.nodes = nodes.length
  summary.edges = edges.length
  summary.issues = issues.length
  return summary
}

/**
 * Read nexuus-bot's registries from a pinned export and emit the graph facts
 * they declare. Every fact is `parsed` with a citation. One unreadable file
 * becomes an issue; it never aborts the rest of the export.
 */
export async function run(input: TargetRegistryInput): Promise<TargetRegistryOutput> {
  const issues: TargetRegistryIssue[] = []
  const { facts } = collect(input.exportDir, issues)
  const nodes = new Map<string, Node>()
  const edges = new Map<string, Edge>()

  const addEdge = (source: string, relation: Relation, target: string): void => {
    const id = `${source}|${relation}|${target}`
    if (edges.has(id)) return
    edges.set(id, { id, source, target, relation, props: {}, provenance: 'parsed' })
  }

  const channelByKey = new Map<string, ChannelFact>()
  for (const channel of facts.channels) {
    if (channelByKey.has(channel.key)) continue
    channelByKey.set(channel.key, channel)
    const id = `nexuus-bot:IpcChannel/${channel.channel}`
    if (nodes.has(id)) continue
    nodes.set(id, {
      id,
      repo: 'nexuus-bot',
      kind: 'IpcChannel',
      label: channel.channel,
      file: channel.file,
      ...(channel.line === undefined ? {} : { line: channel.line }),
      props: { key: channel.key, channel: channel.channel },
      provenance: 'parsed',
      extractor: EXTRACTOR,
    })
  }

  const apiName = facts.preloadApiNames[0] ?? 'desk'
  const capabilityChannel = new Map<string, string>()
  for (const mapping of facts.preload) {
    const channel = channelByKey.get(mapping.channelKey)
    if (!channel) {
      issues.push({
        path: mapping.file,
        ...(mapping.line === undefined ? {} : { line: mapping.line }),
        message: `preload method ${apiName}.${mapping.method} maps to unknown channel key ${mapping.channelKey}`,
      })
      continue
    }
    const id = `nexuus-bot:Capability/${apiName}.${mapping.method}`
    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        repo: 'nexuus-bot',
        kind: 'Capability',
        label: `${apiName}.${mapping.method}`,
        file: mapping.file,
        ...(mapping.line === undefined ? {} : { line: mapping.line }),
        props: {
          api: apiName,
          method: mapping.method,
          channel: channel.channel,
          direction: mapping.direction,
        },
        provenance: 'parsed',
        extractor: EXTRACTOR,
      })
    }
    addEdge(id, 'invokes', `nexuus-bot:IpcChannel/${channel.channel}`)
    if (!capabilityChannel.has(mapping.method)) {
      capabilityChannel.set(mapping.method, channel.channel)
    }
  }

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
    const id = `nexuus-bot:Setting/${setting.key}`
    if (nodes.has(id)) continue
    nodes.set(id, {
      id,
      repo: 'nexuus-bot',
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
    })
  }

  for (const screen of facts.screens) {
    const id = `nexuus-bot:Screen/${screen.key}`
    if (nodes.has(id)) continue
    nodes.set(id, {
      id,
      repo: 'nexuus-bot',
      kind: 'Screen',
      label: screen.label,
      file: screen.file,
      ...(screen.line === undefined ? {} : { line: screen.line }),
      props: { ...(screen.hint === undefined ? {} : { hint: screen.hint }), order: screen.order },
      provenance: 'parsed',
      extractor: EXTRACTOR,
    })
  }

  for (const table of facts.tables) {
    const id = `nexuus-bot:DbTable/${table.name}`
    if (nodes.has(id)) continue
    nodes.set(id, {
      id,
      repo: 'nexuus-bot',
      kind: 'DbTable',
      label: table.name,
      file: table.file,
      ...(table.line === undefined ? {} : { line: table.line }),
      props: { columns: table.columns },
      provenance: 'parsed',
      extractor: EXTRACTOR,
    })
  }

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
    const id = `nexuus-bot:Action/handler/${channel.channel}`
    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        repo: 'nexuus-bot',
        kind: 'Action',
        label: `${handler.method} ${channel.channel}`,
        file: handler.file,
        ...(handler.line === undefined ? {} : { line: handler.line }),
        props: { channel: channel.channel, method: handler.method, role: 'handler' },
        provenance: 'parsed',
        extractor: EXTRACTOR,
      })
    }
    addEdge(`nexuus-bot:IpcChannel/${channel.channel}`, 'handles', id)
  }

  const componentFile = new Map<string, string>()
  for (const component of facts.components) {
    if (!componentFile.has(component.name)) componentFile.set(component.name, component.file)
  }
  const lastScreen = [...facts.screens].sort((a, b) => a.order - b.order).at(-1)
  for (const entry of facts.paths) {
    const view = entry.view ?? lastScreen?.key
    if (view === undefined) continue
    if (!facts.screens.some((screen) => screen.key === view)) continue
    const id = `nexuus-bot:Action/view/${view}`
    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        repo: 'nexuus-bot',
        kind: 'Action',
        label: entry.predicate,
        file: entry.file,
        ...(entry.line === undefined ? {} : { line: entry.line }),
        props: { predicate: entry.predicate, role: 'view-predicate' },
        provenance: 'parsed',
        extractor: EXTRACTOR,
      })
    }
    addEdge(id, 'triggers', `nexuus-bot:Screen/${view}`)
    for (const element of entry.elements) {
      const file = componentFile.get(element)
      if (file === undefined) continue
      for (const call of facts.callSites) {
        if (call.file !== file) continue
        const channel = capabilityChannel.get(call.method)
        if (channel === undefined) continue
        addEdge(`nexuus-bot:Screen/${view}`, 'invokes', `nexuus-bot:IpcChannel/${channel}`)
      }
    }
  }

  for (const call of facts.callSites) {
    const capabilityId = `nexuus-bot:Capability/${call.api}.${call.method}`
    if (!nodes.has(capabilityId)) {
      issues.push({
        path: call.file,
        line: call.line,
        message: `call site uses unknown preload method ${call.api}.${call.method}`,
      })
      continue
    }
    const id = `nexuus-bot:Action/call/${call.api}.${call.method}@${call.file}:${call.line}`
    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        repo: 'nexuus-bot',
        kind: 'Action',
        label: `${call.api}.${call.method}()`,
        file: call.file,
        line: call.line,
        props: { api: call.api, method: call.method, role: 'call-site' },
        provenance: 'parsed',
        extractor: EXTRACTOR,
      })
    }
    addEdge(id, 'invokes', capabilityId)
  }

  const nodeList = [...nodes.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const edgeList = [...edges.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return {
    nodes: nodeList,
    edges: edgeList,
    issues,
    summary: countSummary(nodeList, edgeList, issues),
  }
}
