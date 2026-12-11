import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { run } from './index.ts'

const COMMIT = '4f1c2ab9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3'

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
      Capability: 0,
      nodes: 2,
      edges: 0,
      issues: 0,
    })
  })

  it('maps each preload API method to its channel as a Capability', async () => {
    const output = await run({ exportDir: fixture('preload'), commit: COMMIT })

    expect(output.nodes).toEqual([
      {
        id: 'nexuus-bot:Capability/desk.getVersion',
        repo: 'nexuus-bot',
        kind: 'Capability',
        label: 'desk.getVersion',
        file: 'src/preload/index.ts',
        line: 6,
        props: {
          api: 'desk',
          method: 'getVersion',
          channel: 'app:get-version',
          direction: 'invoke',
        },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Capability/desk.listInbox',
        repo: 'nexuus-bot',
        kind: 'Capability',
        label: 'desk.listInbox',
        file: 'src/preload/index.ts',
        line: 7,
        props: { api: 'desk', method: 'listInbox', channel: 'inbox:list', direction: 'invoke' },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Capability/desk.onAskEvent',
        repo: 'nexuus-bot',
        kind: 'Capability',
        label: 'desk.onAskEvent',
        file: 'src/preload/index.ts',
        line: 13,
        props: { api: 'desk', method: 'onAskEvent', channel: 'ask:event', direction: 'listen' },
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
        props: { key: 'appGetVersion', channel: 'app:get-version' },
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
        props: { key: 'askEvent', channel: 'ask:event' },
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
        props: { key: 'inboxList', channel: 'inbox:list' },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
    ])
    expect(output.edges).toEqual([
      {
        id: 'nexuus-bot:Capability/desk.getVersion|invokes|nexuus-bot:IpcChannel/app:get-version',
        source: 'nexuus-bot:Capability/desk.getVersion',
        target: 'nexuus-bot:IpcChannel/app:get-version',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
      },
      {
        id: 'nexuus-bot:Capability/desk.listInbox|invokes|nexuus-bot:IpcChannel/inbox:list',
        source: 'nexuus-bot:Capability/desk.listInbox',
        target: 'nexuus-bot:IpcChannel/inbox:list',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
      },
      {
        id: 'nexuus-bot:Capability/desk.onAskEvent|invokes|nexuus-bot:IpcChannel/ask:event',
        source: 'nexuus-bot:Capability/desk.onAskEvent',
        target: 'nexuus-bot:IpcChannel/ask:event',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
      },
    ])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 3,
      DbTable: 0,
      Setting: 0,
      Screen: 0,
      Action: 0,
      Capability: 3,
      nodes: 6,
      edges: 3,
      issues: 0,
    })
  })

  it('records each window.desk call site as an Action invoking its Capability', async () => {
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
        id: 'nexuus-bot:Capability/desk.getVersion',
        repo: 'nexuus-bot',
        kind: 'Capability',
        label: 'desk.getVersion',
        file: 'src/preload/index.ts',
        line: 5,
        props: {
          api: 'desk',
          method: 'getVersion',
          channel: 'app:get-version',
          direction: 'invoke',
        },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
      {
        id: 'nexuus-bot:Capability/desk.listInbox',
        repo: 'nexuus-bot',
        kind: 'Capability',
        label: 'desk.listInbox',
        file: 'src/preload/index.ts',
        line: 6,
        props: { api: 'desk', method: 'listInbox', channel: 'inbox:list', direction: 'invoke' },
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
        line: 3,
        props: { key: 'inboxList', channel: 'inbox:list' },
        provenance: 'parsed',
        extractor: 'target-registry',
      },
    ])
    expect(output.edges).toEqual([
      {
        id: 'nexuus-bot:Action/call/desk.getVersion@src/renderer/src/App.tsx:6|invokes|nexuus-bot:Capability/desk.getVersion',
        source: 'nexuus-bot:Action/call/desk.getVersion@src/renderer/src/App.tsx:6',
        target: 'nexuus-bot:Capability/desk.getVersion',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
      },
      {
        id: 'nexuus-bot:Action/call/desk.listInbox@src/renderer/src/App.tsx:9|invokes|nexuus-bot:Capability/desk.listInbox',
        source: 'nexuus-bot:Action/call/desk.listInbox@src/renderer/src/App.tsx:9',
        target: 'nexuus-bot:Capability/desk.listInbox',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
      },
      {
        id: 'nexuus-bot:Capability/desk.getVersion|invokes|nexuus-bot:IpcChannel/app:get-version',
        source: 'nexuus-bot:Capability/desk.getVersion',
        target: 'nexuus-bot:IpcChannel/app:get-version',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
      },
      {
        id: 'nexuus-bot:Capability/desk.listInbox|invokes|nexuus-bot:IpcChannel/inbox:list',
        source: 'nexuus-bot:Capability/desk.listInbox',
        target: 'nexuus-bot:IpcChannel/inbox:list',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
      },
    ])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 2,
      DbTable: 0,
      Setting: 0,
      Screen: 0,
      Action: 2,
      Capability: 2,
      nodes: 6,
      edges: 4,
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
    expect(output.edges).toEqual([])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 0,
      DbTable: 0,
      Setting: 3,
      Screen: 0,
      Action: 0,
      Capability: 0,
      nodes: 3,
      edges: 0,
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
      Capability: 0,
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
      Capability: 0,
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
      },
      {
        id: 'nexuus-bot:IpcChannel/settings:set|handles|nexuus-bot:Action/handler/settings:set',
        source: 'nexuus-bot:IpcChannel/settings:set',
        target: 'nexuus-bot:Action/handler/settings:set',
        relation: 'handles',
        props: {},
        provenance: 'parsed',
      },
      {
        id: 'nexuus-bot:IpcChannel/update:check|handles|nexuus-bot:Action/handler/update:check',
        source: 'nexuus-bot:IpcChannel/update:check',
        target: 'nexuus-bot:Action/handler/update:check',
        relation: 'handles',
        props: {},
        provenance: 'parsed',
      },
      {
        id: 'nexuus-bot:IpcChannel/update:state|handles|nexuus-bot:Action/handler/update:state',
        source: 'nexuus-bot:IpcChannel/update:state',
        target: 'nexuus-bot:Action/handler/update:state',
        relation: 'handles',
        props: {},
        provenance: 'parsed',
      },
    ])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 4,
      DbTable: 0,
      Setting: 0,
      Screen: 0,
      Action: 4,
      Capability: 0,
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
      },
      {
        id: 'nexuus-bot:Action/view/inbox|triggers|nexuus-bot:Screen/inbox',
        source: 'nexuus-bot:Action/view/inbox',
        target: 'nexuus-bot:Screen/inbox',
        relation: 'triggers',
        props: {},
        provenance: 'parsed',
      },
      {
        id: 'nexuus-bot:Action/view/settings|triggers|nexuus-bot:Screen/settings',
        source: 'nexuus-bot:Action/view/settings',
        target: 'nexuus-bot:Screen/settings',
        relation: 'triggers',
        props: {},
        provenance: 'parsed',
      },
    ])
    expect(output.issues).toEqual([])
    expect(output.summary).toEqual({
      IpcChannel: 0,
      DbTable: 0,
      Setting: 0,
      Screen: 3,
      Action: 3,
      Capability: 0,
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
      },
      {
        id: 'nexuus-bot:Screen/inbox|invokes|nexuus-bot:IpcChannel/inbox:list',
        source: 'nexuus-bot:Screen/inbox',
        target: 'nexuus-bot:IpcChannel/inbox:list',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
      },
      {
        id: 'nexuus-bot:Screen/settings|invokes|nexuus-bot:IpcChannel/settings:list',
        source: 'nexuus-bot:Screen/settings',
        target: 'nexuus-bot:IpcChannel/settings:list',
        relation: 'invokes',
        props: {},
        provenance: 'parsed',
      },
    ])
    expect(output.issues).toEqual([])
    const nodeIds = new Set(output.nodes.map((node) => node.id))
    for (const edge of output.edges) {
      expect(nodeIds.has(edge.source)).toBe(true)
      expect(nodeIds.has(edge.target)).toBe(true)
    }
  })
})
