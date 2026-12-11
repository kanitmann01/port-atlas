import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { edgeSchema, nodeSchema } from '../../shared/contracts.ts'
import { fileNodeId } from '../../shared/ids.ts'
import { repo, run } from './index.ts'

const COMMIT = '4f1c2ab9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3'

const GOLDEN_FIXTURES = [
  'ipc-channels',
  'preload',
  'call-sites',
  'settings',
  'rail-views',
  'db-tables',
  'handlers',
  'path-predicates',
  'screen-channels',
  'view-scope',
  'handler-on',
  'optional-call',
] as const

const fixture = (name: string): string =>
  fileURLToPath(new URL(`../../../test/fixtures/target-registry/${name}`, import.meta.url))

describe('target registry adapter', () => {
  it('emits one IpcChannel node per IPC_CHANNELS entry', async () => {
    const output = await run({ exportDir: fixture('ipc-channels'), commit: COMMIT })

    expect(output.nodes).toEqual([
      {
        id: 'nexuus-bot:IpcChannel/app:get-version',
        repo: 'nexuus-bot',
        kind: 'IpcChannel',
        label: 'app:get-version',
        file: 'src/shared/ipc-channels.ts',
        line: 6,
        props: { key: 'appGetVersion', channel: 'app:get-version' },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:IpcChannel/inbox:list',
        repo: 'nexuus-bot',
        kind: 'IpcChannel',
        label: 'inbox:list',
        file: 'src/shared/ipc-channels.ts',
        line: 7,
        props: { key: 'inboxList', channel: 'inbox:list' },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
    ])
    expect(output.edges).toEqual([])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 2,
      DbTable: 0,
      Setting: 0,
      Screen: 0,
      Action: 0,
      nodes: 2,
      edges: 0,
      issues: 0,
    })
  })

  it('records the preload exposure on each channel', async () => {
    const output = await run({ exportDir: fixture('preload'), commit: COMMIT })

    expect(output.nodes).toEqual([
      {
        id: 'nexuus-bot:IpcChannel/app:get-version',
        repo: 'nexuus-bot',
        kind: 'IpcChannel',
        label: 'app:get-version',
        file: 'src/shared/ipc-channels.ts',
        line: 2,
        props: {
          key: 'appGetVersion',
          channel: 'app:get-version',
          preload: {
            api: 'desk',
            method: 'getVersion',
            direction: 'invoke',
            file: 'src/preload/index.ts',
            line: 6,
          },
        },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:IpcChannel/ask:event',
        repo: 'nexuus-bot',
        kind: 'IpcChannel',
        label: 'ask:event',
        file: 'src/shared/ipc-channels.ts',
        line: 4,
        props: {
          key: 'askEvent',
          channel: 'ask:event',
          preload: {
            api: 'desk',
            method: 'onAskEvent',
            direction: 'listen',
            file: 'src/preload/index.ts',
            line: 13,
          },
        },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:IpcChannel/inbox:list',
        repo: 'nexuus-bot',
        kind: 'IpcChannel',
        label: 'inbox:list',
        file: 'src/shared/ipc-channels.ts',
        line: 3,
        props: {
          key: 'inboxList',
          channel: 'inbox:list',
          preload: {
            api: 'desk',
            method: 'listInbox',
            direction: 'invoke',
            file: 'src/preload/index.ts',
            line: 7,
          },
        },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
    ])
    expect(output.edges).toEqual([])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 3,
      DbTable: 0,
      Setting: 0,
      Screen: 0,
      Action: 0,
      nodes: 3,
      edges: 0,
      issues: 0,
    })
  })

  it('records each window.desk call site as an Action invoking its channel', async () => {
    const output = await run({ exportDir: fixture('call-sites'), commit: COMMIT })

    expect(output.nodes).toEqual([
      {
        id: 'nexuus-bot:Action/call/desk.getVersion@src/renderer/src/App.tsx:6',
        repo: 'nexuus-bot',
        kind: 'Action',
        label: 'desk.getVersion()',
        file: 'src/renderer/src/App.tsx',
        line: 6,
        props: { api: 'desk', method: 'getVersion', role: 'call-site' },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Action/call/desk.listInbox@src/renderer/src/App.tsx:9',
        repo: 'nexuus-bot',
        kind: 'Action',
        label: 'desk.listInbox()',
        file: 'src/renderer/src/App.tsx',
        line: 9,
        props: { api: 'desk', method: 'listInbox', role: 'call-site' },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:IpcChannel/app:get-version',
        repo: 'nexuus-bot',
        kind: 'IpcChannel',
        label: 'app:get-version',
        file: 'src/shared/ipc-channels.ts',
        line: 2,
        props: {
          key: 'appGetVersion',
          channel: 'app:get-version',
          preload: {
            api: 'desk',
            method: 'getVersion',
            direction: 'invoke',
            file: 'src/preload/index.ts',
            line: 5,
          },
        },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:IpcChannel/inbox:list',
        repo: 'nexuus-bot',
        kind: 'IpcChannel',
        label: 'inbox:list',
        file: 'src/shared/ipc-channels.ts',
        line: 3,
        props: {
          key: 'inboxList',
          channel: 'inbox:list',
          preload: {
            api: 'desk',
            method: 'listInbox',
            direction: 'invoke',
            file: 'src/preload/index.ts',
            line: 6,
          },
        },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
    ])
    expect(output.edges).toEqual([
      {
        id: 'nexuus-bot:Action/call/desk.getVersion@src/renderer/src/App.tsx:6|invokes|nexuus-bot:IpcChannel/app:get-version',
        source: 'nexuus-bot:Action/call/desk.getVersion@src/renderer/src/App.tsx:6',
        target: 'nexuus-bot:IpcChannel/app:get-version',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
        evidence: ['src/renderer/src/App.tsx:6'],
      },
      {
        id: 'nexuus-bot:Action/call/desk.listInbox@src/renderer/src/App.tsx:9|invokes|nexuus-bot:IpcChannel/inbox:list',
        source: 'nexuus-bot:Action/call/desk.listInbox@src/renderer/src/App.tsx:9',
        target: 'nexuus-bot:IpcChannel/inbox:list',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
        evidence: ['src/renderer/src/App.tsx:9'],
      },
    ])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 2,
      DbTable: 0,
      Setting: 0,
      Screen: 0,
      Action: 2,
      nodes: 4,
      edges: 2,
      issues: 0,
    })
  })

  it('emits a Setting node per definition, flagged when the setting is in effect', async () => {
    const output = await run({ exportDir: fixture('settings'), commit: COMMIT })

    expect(output.nodes).toEqual([
      {
        id: 'nexuus-bot:Setting/daily_cap',
        repo: 'nexuus-bot',
        kind: 'Setting',
        label: 'daily_cap',
        file: 'src/shared/settings.ts',
        line: 32,
        props: { kind: 'choice', defaultValue: 3, options: [3, 1, 0], inEffect: false },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Setting/mail_enabled',
        repo: 'nexuus-bot',
        kind: 'Setting',
        label: 'mail_enabled',
        file: 'src/shared/settings.ts',
        line: 30,
        props: { kind: 'boolean', defaultValue: false, inEffect: true },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Setting/semantic_memory',
        repo: 'nexuus-bot',
        kind: 'Setting',
        label: 'semantic_memory',
        file: 'src/shared/settings.ts',
        line: 31,
        props: { kind: 'boolean', defaultValue: true, inEffect: false },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
    ])
    expect(output.edges).toEqual([
      {
        id: 'nexuus-bot:File/src/shared/settings.ts|contains|nexuus-bot:Setting/daily_cap',
        source: 'nexuus-bot:File/src/shared/settings.ts',
        target: 'nexuus-bot:Setting/daily_cap',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: ['src/shared/settings.ts:32'],
      },
      {
        id: 'nexuus-bot:File/src/shared/settings.ts|contains|nexuus-bot:Setting/mail_enabled',
        source: 'nexuus-bot:File/src/shared/settings.ts',
        target: 'nexuus-bot:Setting/mail_enabled',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: ['src/shared/settings.ts:30'],
      },
      {
        id: 'nexuus-bot:File/src/shared/settings.ts|contains|nexuus-bot:Setting/semantic_memory',
        source: 'nexuus-bot:File/src/shared/settings.ts',
        target: 'nexuus-bot:Setting/semantic_memory',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: ['src/shared/settings.ts:31'],
      },
    ])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 0,
      DbTable: 0,
      Setting: 3,
      Screen: 0,
      Action: 0,
      nodes: 3,
      edges: 3,
      issues: 0,
    })
  })

  it('emits a Screen node per rail view, in rail order', async () => {
    const output = await run({ exportDir: fixture('rail-views'), commit: COMMIT })

    expect(output.nodes).toEqual([
      {
        id: 'nexuus-bot:Screen/desk',
        repo: 'nexuus-bot',
        kind: 'Screen',
        label: 'Desk',
        file: 'src/renderer/src/App.tsx',
        line: 4,
        props: { hint: 'What needs you now', order: 0 },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Screen/inbox',
        repo: 'nexuus-bot',
        kind: 'Screen',
        label: 'Inbox',
        file: 'src/renderer/src/App.tsx',
        line: 5,
        props: { hint: 'Messages and requests', order: 1 },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Screen/settings',
        repo: 'nexuus-bot',
        kind: 'Screen',
        label: 'Settings',
        file: 'src/renderer/src/App.tsx',
        line: 6,
        props: { hint: 'Endpoints, local data and models', order: 2 },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
    ])
    expect(output.edges).toEqual([])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 0,
      DbTable: 0,
      Setting: 0,
      Screen: 3,
      Action: 0,
      nodes: 3,
      edges: 0,
      issues: 0,
    })
  })

  it('emits a DbTable node per sqliteTable with its columns', async () => {
    const output = await run({ exportDir: fixture('db-tables'), commit: COMMIT })

    expect(output.nodes).toEqual([
      {
        id: 'nexuus-bot:DbTable/inbox_items',
        repo: 'nexuus-bot',
        kind: 'DbTable',
        label: 'inbox_items',
        file: 'src/main/database/schema.ts',
        line: 15,
        props: { columns: ['id', 'title', 'body', 'read'] },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:DbTable/meta',
        repo: 'nexuus-bot',
        kind: 'DbTable',
        label: 'meta',
        file: 'src/main/database/schema.ts',
        line: 6,
        props: { columns: ['key', 'value', 'updated_at'] },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
    ])
    expect(output.edges).toEqual([])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 0,
      DbTable: 2,
      Setting: 0,
      Screen: 0,
      Action: 0,
      nodes: 2,
      edges: 0,
      issues: 0,
    })
  })

  it('links each IpcChannel to its handler, including handlers registered in a loop', async () => {
    const output = await run({ exportDir: fixture('handlers'), commit: COMMIT })

    expect(output.nodes.map((node) => [node.id, node.kind, node.line, node.props])).toEqual([
      [
        'nexuus-bot:Action/handler/settings:list',
        'Action',
        5,
        { channel: 'settings:list', method: 'handle', role: 'handler' },
      ],
      [
        'nexuus-bot:Action/handler/settings:set',
        'Action',
        6,
        { channel: 'settings:set', method: 'handle', role: 'handler' },
      ],
      [
        'nexuus-bot:Action/handler/update:check',
        'Action',
        13,
        { channel: 'update:check', method: 'handle', role: 'handler' },
      ],
      [
        'nexuus-bot:Action/handler/update:state',
        'Action',
        13,
        { channel: 'update:state', method: 'handle', role: 'handler' },
      ],
      [
        'nexuus-bot:IpcChannel/settings:list',
        'IpcChannel',
        2,
        { key: 'settingsList', channel: 'settings:list' },
      ],
      [
        'nexuus-bot:IpcChannel/settings:set',
        'IpcChannel',
        3,
        { key: 'settingsSet', channel: 'settings:set' },
      ],
      [
        'nexuus-bot:IpcChannel/update:check',
        'IpcChannel',
        5,
        { key: 'updateCheck', channel: 'update:check' },
      ],
      [
        'nexuus-bot:IpcChannel/update:state',
        'IpcChannel',
        4,
        { key: 'updateState', channel: 'update:state' },
      ],
    ])
    expect(output.edges).toEqual([
      {
        id: 'nexuus-bot:IpcChannel/settings:list|handles|nexuus-bot:Action/handler/settings:list',
        source: 'nexuus-bot:IpcChannel/settings:list',
        target: 'nexuus-bot:Action/handler/settings:list',
        relation: 'handles',
        props: {},
        provenance: 'parsed',
        evidence: ['src/main/ipc.ts:5'],
      },
      {
        id: 'nexuus-bot:IpcChannel/settings:set|handles|nexuus-bot:Action/handler/settings:set',
        source: 'nexuus-bot:IpcChannel/settings:set',
        target: 'nexuus-bot:Action/handler/settings:set',
        relation: 'handles',
        props: {},
        provenance: 'parsed',
        evidence: ['src/main/ipc.ts:6'],
      },
      {
        id: 'nexuus-bot:IpcChannel/update:check|handles|nexuus-bot:Action/handler/update:check',
        source: 'nexuus-bot:IpcChannel/update:check',
        target: 'nexuus-bot:Action/handler/update:check',
        relation: 'handles',
        props: {},
        provenance: 'parsed',
        evidence: ['src/main/ipc.ts:13'],
      },
      {
        id: 'nexuus-bot:IpcChannel/update:state|handles|nexuus-bot:Action/handler/update:state',
        source: 'nexuus-bot:IpcChannel/update:state',
        target: 'nexuus-bot:Action/handler/update:state',
        relation: 'handles',
        props: {},
        provenance: 'parsed',
        evidence: ['src/main/ipc.ts:13'],
      },
    ])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 4,
      DbTable: 0,
      Setting: 0,
      Screen: 0,
      Action: 4,
      nodes: 8,
      edges: 4,
      issues: 0,
    })
  })

  it('records the view path predicates as Actions triggering their Screen', async () => {
    const output = await run({ exportDir: fixture('path-predicates'), commit: COMMIT })

    expect(output.nodes).toEqual([
      {
        id: 'nexuus-bot:Action/view/desk',
        repo: 'nexuus-bot',
        kind: 'Action',
        label: "active === 'desk'",
        file: 'src/renderer/src/App.tsx',
        line: 19,
        props: { predicate: "active === 'desk'", role: 'view-predicate' },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Action/view/inbox',
        repo: 'nexuus-bot',
        kind: 'Action',
        label: "active === 'inbox'",
        file: 'src/renderer/src/App.tsx',
        line: 19,
        props: { predicate: "active === 'inbox'", role: 'view-predicate' },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Action/view/settings',
        repo: 'nexuus-bot',
        kind: 'Action',
        label: 'else',
        file: 'src/renderer/src/App.tsx',
        line: 19,
        props: { predicate: 'else', role: 'view-predicate' },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Screen/desk',
        repo: 'nexuus-bot',
        kind: 'Screen',
        label: 'Desk',
        file: 'src/renderer/src/App.tsx',
        line: 4,
        props: { hint: 'What needs you now', order: 0 },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Screen/inbox',
        repo: 'nexuus-bot',
        kind: 'Screen',
        label: 'Inbox',
        file: 'src/renderer/src/App.tsx',
        line: 5,
        props: { hint: 'Messages and requests', order: 1 },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Screen/settings',
        repo: 'nexuus-bot',
        kind: 'Screen',
        label: 'Settings',
        file: 'src/renderer/src/App.tsx',
        line: 6,
        props: { hint: 'Endpoints, local data and models', order: 2 },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
    ])
    expect(output.edges).toEqual([
      {
        id: 'nexuus-bot:Action/view/desk|triggers|nexuus-bot:Screen/desk',
        source: 'nexuus-bot:Action/view/desk',
        target: 'nexuus-bot:Screen/desk',
        relation: 'triggers',
        props: {},
        provenance: 'parsed',
        evidence: ['src/renderer/src/App.tsx:19'],
      },
      {
        id: 'nexuus-bot:Action/view/inbox|triggers|nexuus-bot:Screen/inbox',
        source: 'nexuus-bot:Action/view/inbox',
        target: 'nexuus-bot:Screen/inbox',
        relation: 'triggers',
        props: {},
        provenance: 'parsed',
        evidence: ['src/renderer/src/App.tsx:19'],
      },
      {
        id: 'nexuus-bot:Action/view/settings|triggers|nexuus-bot:Screen/settings',
        source: 'nexuus-bot:Action/view/settings',
        target: 'nexuus-bot:Screen/settings',
        relation: 'triggers',
        props: {},
        provenance: 'parsed',
        evidence: ['src/renderer/src/App.tsx:19'],
      },
    ])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 0,
      DbTable: 0,
      Setting: 0,
      Screen: 3,
      Action: 3,
      nodes: 6,
      edges: 3,
      issues: 0,
    })
  })

  it('links each Screen to the channels the components it renders invoke', async () => {
    const output = await run({ exportDir: fixture('screen-channels'), commit: COMMIT })

    const screenEdges = output.edges.filter((edge) => edge.source.startsWith('nexuus-bot:Screen/'))
    expect(screenEdges).toEqual([
      {
        id: 'nexuus-bot:Screen/desk|invokes|nexuus-bot:IpcChannel/brief:get',
        source: 'nexuus-bot:Screen/desk',
        target: 'nexuus-bot:IpcChannel/brief:get',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
        evidence: ['src/renderer/src/desk-view.tsx:6'],
      },
      {
        id: 'nexuus-bot:Screen/inbox|invokes|nexuus-bot:IpcChannel/inbox:list',
        source: 'nexuus-bot:Screen/inbox',
        target: 'nexuus-bot:IpcChannel/inbox:list',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
        evidence: ['src/renderer/src/inbox-view.tsx:5'],
      },
      {
        id: 'nexuus-bot:Screen/settings|invokes|nexuus-bot:IpcChannel/settings:list',
        source: 'nexuus-bot:Screen/settings',
        target: 'nexuus-bot:IpcChannel/settings:list',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
        evidence: ['src/renderer/src/settings-view.tsx:5'],
      },
    ])
    expect(output.issues).toEqual([])
    const nodeIds = new Set(output.nodes.map((node) => node.id))
    for (const edge of output.edges) {
      expect(nodeIds.has(edge.source)).toBe(true)
      expect(nodeIds.has(edge.target)).toBe(true)
    }
  })

  it.each(GOLDEN_FIXTURES)('emits schema-valid nodes and edges from %s', async (name) => {
    const output = await run({ exportDir: fixture(name), commit: COMMIT })

    for (const node of output.nodes) expect(() => nodeSchema.parse(node)).not.toThrow()
    for (const edge of output.edges) expect(() => edgeSchema.parse(edge)).not.toThrow()
  })

  it.each(GOLDEN_FIXTURES)(
    'emits only edges whose endpoints it emitted or the exact File of the other endpoint from %s',
    async (name) => {
      const output = await run({ exportDir: fixture(name), commit: COMMIT })

      const byId = new Map(output.nodes.map((node) => [node.id, node]))
      for (const edge of output.edges) {
        const source = byId.get(edge.source)
        const target = byId.get(edge.target)
        // A File node belongs to the substrate, so a registry edge names it
        // exactly: the file property of the other endpoint, never a guess.
        expect(edge.source).toBe(source?.id ?? fileNodeId(repo, target?.file ?? 'missing'))
        expect(edge.target).toBe(target?.id ?? fileNodeId(repo, source?.file ?? 'missing'))
      }
    },
  )

  it('records an issue for a rendered element with no component file', async () => {
    const output = await run({ exportDir: fixture('missing-component'), commit: COMMIT })

    expect(output.issues).toEqual([
      {
        path: 'src/renderer/src/App.tsx',
        line: 16,
        message: 'no component file for GhostView',
      },
    ])
  })

  it('ignores ternaries that are not the view-selection chain', async () => {
    const output = await run({ exportDir: fixture('view-scope'), commit: COMMIT })

    expect(
      output.nodes
        .filter((node) => node.id.startsWith('nexuus-bot:Action/view/'))
        .map((node) => [node.id, node.line]),
    ).toEqual([
      ['nexuus-bot:Action/view/desk', 22],
      ['nexuus-bot:Action/view/settings', 22],
    ])
  })

  it('links an event channel to an ipcMain.on handler', async () => {
    const output = await run({ exportDir: fixture('handler-on'), commit: COMMIT })

    expect(output.nodes.map((node) => [node.id, node.kind, node.props])).toEqual([
      [
        'nexuus-bot:Action/handler/ask:event',
        'Action',
        { channel: 'ask:event', method: 'on', role: 'handler' },
      ],
      ['nexuus-bot:IpcChannel/ask:event', 'IpcChannel', { key: 'askEvent', channel: 'ask:event' }],
    ])
    expect(output.edges.map((edge) => [edge.source, edge.relation, edge.target])).toEqual([
      ['nexuus-bot:IpcChannel/ask:event', 'handles', 'nexuus-bot:Action/handler/ask:event'],
    ])
  })

  it('records an optional-chained call site as an Action', async () => {
    const output = await run({ exportDir: fixture('optional-call'), commit: COMMIT })

    expect(output.nodes.map((node) => node.id)).toEqual([
      'nexuus-bot:Action/call/desk.onMailChanged@src/renderer/src/ask-starters.tsx:2',
      'nexuus-bot:IpcChannel/mail:changed',
    ])
    expect(output.edges.map((edge) => [edge.source, edge.relation, edge.target])).toEqual([
      [
        'nexuus-bot:Action/call/desk.onMailChanged@src/renderer/src/ask-starters.tsx:2',
        'invokes',
        'nexuus-bot:IpcChannel/mail:changed',
      ],
    ])
  })

  it('attributes a screen channel edge only to calls on the exposed API', async () => {
    const output = await run({ exportDir: fixture('api-attribution'), commit: COMMIT })

    expect(output.nodes.map((node) => node.id)).toEqual([
      'nexuus-bot:Action/view/desk',
      'nexuus-bot:IpcChannel/brief:get',
      'nexuus-bot:Screen/desk',
    ])
    expect(output.edges.filter((edge) => edge.relation === 'invokes')).toEqual([])
  })

  it('follows one alias level and reports the ones it cannot follow', async () => {
    const output = await run({ exportDir: fixture('aliased-call'), commit: COMMIT })

    expect(output.nodes.map((node) => node.id)).toEqual([
      'nexuus-bot:Action/call/desk.getVersion@src/renderer/src/use-desk.ts:2',
      'nexuus-bot:IpcChannel/app:get-version',
      'nexuus-bot:IpcChannel/inbox:list',
    ])
    expect(output.issues).toEqual([
      {
        path: 'src/renderer/src/use-desk.ts',
        line: 4,
        message: 'cannot follow alias second = desk',
      },
    ])
  })

  it('records an issue when the preload exposes no API name', async () => {
    const output = await run({ exportDir: fixture('no-api-name'), commit: COMMIT })

    expect(output.issues).toEqual([
      { path: 'src/preload/index.ts', line: 5, message: 'preload exposes no API name' },
    ])
    expect(output.nodes.map((node) => [node.id, node.props.preload])).toEqual([
      [
        'nexuus-bot:IpcChannel/app:get-version',
        { method: 'getVersion', direction: 'invoke', file: 'src/preload/index.ts', line: 5 },
      ],
    ])
  })

  it('records an issue when the preload exposes more than one API name', async () => {
    const output = await run({ exportDir: fixture('several-api-names'), commit: COMMIT })

    expect(output.issues).toEqual([
      {
        path: 'src/preload/index.ts',
        line: 8,
        message: 'preload exposes more than one API name: desk, admin',
      },
    ])
    expect(output.nodes.map((node) => [node.id, node.props.preload])).toEqual([
      [
        'nexuus-bot:IpcChannel/app:get-version',
        { method: 'getVersion', direction: 'invoke', file: 'src/preload/index.ts', line: 5 },
      ],
    ])
  })
})
