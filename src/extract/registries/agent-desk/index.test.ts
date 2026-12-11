import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { DanglingEdgesError } from '../../../core/graph/errors.ts'
import { GraphStore } from '../../../core/graph/store.ts'
import type { Edge } from '../../../shared/contracts.ts'
import { run } from './index.ts'
import { cleanupDirs, tempExport, writeFile } from './test-utils.ts'

/** A small export sampled from agent-desk's registries, read-only. */
const FIXTURE = fileURLToPath(
  new URL('../../../../test/fixtures/agent-desk-export', import.meta.url),
)

const SUMMARY_ZERO = {
  routes: 0,
  screens: 0,
  actions: 0,
  settings: 0,
  preferences: 0,
  flows: 0,
  flowSteps: 0,
  loopSteps: 0,
  nodes: 0,
  edges: 0,
  issues: 0,
}

afterEach(cleanupDirs)

describe('the agent-desk registry adapter', () => {
  it('returns an empty graph for an empty export', async () => {
    const result = await run({ exportDir: tempExport(), commit: 'abc1234' })

    expect(result.nodes).toEqual([])
    expect(result.edges).toEqual([])
    expect(result.issues).toEqual([])
    expect(result.summary).toEqual(SUMMARY_ZERO)
  })

  it('records an issue for each unreadable file and keeps the rest of the export', async () => {
    const exportDir = tempExport()
    writeFile(exportDir, 'src/bad.py', 'x = 1\ndef broken(\n')
    writeFile(exportDir, 'src/app/server/static/navigation.json', 'not json')
    writeFile(exportDir, 'frontend/navigation.json', '[{"href": 42, "label": "Broken"}]')
    writeFile(exportDir, 'frontend/src/App.tsx', 'export default function App( {\n')
    writeFile(
      exportDir,
      'src/app/settings.py',
      ['TOGGLES = {', '    "mail_enabled": False,', '}', ''].join('\n'),
    )

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(result.issues.map((issue) => [issue.path, issue.line ?? null])).toEqual([
      ['frontend/navigation.json', null],
      ['frontend/src/App.tsx', 2],
      ['src/app/server/static/navigation.json', null],
      ['src/bad.py', 2],
    ])
    expect(result.issues.map((issue) => issue.message)).toEqual([
      expect.stringMatching(/^Could not read a navigation entry: /),
      expect.stringMatching(/^Could not parse the app shell: /),
      expect.stringMatching(/^Could not read the navigation manifest: /),
      expect.stringMatching(/^Could not parse the Python file: /),
    ])
    expect(result.nodes.map((n) => n.id)).toEqual(['agent-desk:Setting/mail_enabled'])
    expect(result.summary.issues).toBe(4)
  })

  it('reads only the export, never a live repository beside it', async () => {
    const root = tempExport()
    const exportDir = join(root, 'export')
    const liveDir = join(root, 'agent-desk')
    writeFile(
      exportDir,
      'src/app/server/static/navigation.json',
      '[{"href": "/inbox", "label": "Inbox"}]',
    )
    writeFile(exportDir, 'src/app/settings.py', 'TOGGLES = {"mail_enabled": False}\n')
    // If the live repository were opened these would change the graph: one
    // extra toggle, a FlowStep, and a manifest that cannot be read.
    writeFile(liveDir, 'src/app/settings.py', 'TOGGLES = {"live_only_toggle": True}\n')
    writeFile(liveDir, 'frontend/src/App.tsx', 'if (isLivePath(pathname)) return <LiveApp />\n')
    writeFile(liveDir, 'src/app/server/static/navigation.json', 'not json')

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(result.nodes.map((n) => n.id)).toEqual([
      'agent-desk:Screen/inbox',
      'agent-desk:Setting/mail_enabled',
    ])
    expect(result.issues).toEqual([])
  })

  it('maps the whole fixture export', async () => {
    const result = await run({ exportDir: FIXTURE, commit: 'abc1234' })

    expect(result.nodes.map((n) => [n.id, n.kind, n.label, n.file, n.line, n.props])).toEqual([
      [
        'agent-desk:Action/_agents_thumb',
        'Action',
        '_agents_thumb',
        'src/app/server/routes.py',
        17,
        {},
      ],
      [
        'agent-desk:Action/_agents_thumb_file',
        'Action',
        '_agents_thumb_file',
        'src/app/server/routes.py',
        18,
        {},
      ],
      [
        'agent-desk:Action/_inbox_snooze',
        'Action',
        '_inbox_snooze',
        'src/app/server/routes.py',
        22,
        {},
      ],
      [
        'agent-desk:Action/_send_inbox',
        'Action',
        '_send_inbox',
        'src/app/server/routes.py',
        16,
        {},
      ],
      [
        'agent-desk:Action/_send_index',
        'Action',
        '_send_index',
        'src/app/server/routes.py',
        15,
        {},
      ],
      ['agent-desk:Flow/agent-loop', 'Flow', 'Agent loop pass', 'src/app/loop.py', 9, {}],
      ['agent-desk:Flow/app-shell', 'Flow', 'App shell routing', 'frontend/src/App.tsx', 11, {}],
      [
        'agent-desk:FlowStep/assistant',
        'FlowStep',
        'Assistant',
        'frontend/src/App.tsx',
        12,
        {
          predicate: 'isAssistantPath',
          path: '/assistant',
          component: 'AssistantApp',
          order: 2,
          branch: 'if',
        },
      ],
      [
        'agent-desk:FlowStep/dashboard',
        'FlowStep',
        'Dashboard',
        'frontend/src/App.tsx',
        13,
        { path: '/', component: 'DashboardApp', order: 4, branch: 'default' },
      ],
      [
        'agent-desk:FlowStep/inbox',
        'FlowStep',
        'Inbox',
        'frontend/src/App.tsx',
        11,
        { predicate: 'isInboxPath', path: '/inbox', component: 'InboxApp', order: 1, branch: 'if' },
      ],
      [
        'agent-desk:FlowStep/marketplace',
        'FlowStep',
        'Marketplace',
        'frontend/src/App.tsx',
        13,
        {
          predicate: 'isMarketplacePath',
          path: '/marketplace',
          component: 'MarketplaceApp',
          order: 3,
          branch: 'ternary',
        },
      ],
      [
        'agent-desk:LoopStep/deskcheck',
        'LoopStep',
        'deskcheck',
        'src/app/loop.py',
        9,
        { name: 'deskcheck', order: 100 },
      ],
      [
        'agent-desk:LoopStep/update',
        'LoopStep',
        'update',
        'src/app/loop.py',
        10,
        { name: 'update', order: 800 },
      ],
      [
        'agent-desk:Preference/daily_cap',
        'Preference',
        'daily_cap',
        'src/app/settings.py',
        9,
        { key: 'daily_cap', options: [3, 1, 0] },
      ],
      [
        'agent-desk:Route/GET:/',
        'Route',
        'GET /',
        'src/app/server/routes.py',
        15,
        { method: 'GET', path: '/', handler: '_send_index' },
      ],
      [
        'agent-desk:Route/GET:/agents/templates/',
        'Route',
        'GET /agents/templates/',
        'src/app/server/routes.py',
        17,
        {
          method: 'GET',
          path: '/agents/templates/',
          handler: '_agents_thumb',
          prefix: true,
          arg: 'rest',
        },
      ],
      [
        'agent-desk:Route/GET:/agents/templates/thumb',
        'Route',
        'GET /agents/templates/thumb',
        'src/app/server/routes.py',
        18,
        { method: 'GET', path: '/agents/templates/thumb', handler: '_agents_thumb_file' },
      ],
      [
        'agent-desk:Route/GET:/inbox',
        'Route',
        'GET /inbox',
        'src/app/server/routes.py',
        16,
        { method: 'GET', path: '/inbox', handler: '_send_inbox' },
      ],
      [
        'agent-desk:Route/POST:/api/inbox/snooze',
        'Route',
        'POST /api/inbox/snooze',
        'src/app/server/routes.py',
        22,
        { method: 'POST', path: '/api/inbox/snooze', handler: '_inbox_snooze' },
      ],
      [
        'agent-desk:Screen/assistant',
        'Screen',
        'Assistant',
        'src/app/server/static/navigation.json',
        4,
        { href: '/assistant', label: 'Assistant' },
      ],
      [
        'agent-desk:Screen/inbox',
        'Screen',
        'Inbox',
        'src/app/server/static/navigation.json',
        3,
        { href: '/inbox', label: 'Inbox' },
      ],
      [
        'agent-desk:Screen/marketplace',
        'Screen',
        'Plugins',
        'src/app/server/static/navigation.json',
        5,
        { href: '/marketplace', label: 'Plugins' },
      ],
      [
        'agent-desk:Screen/root',
        'Screen',
        'Dashboard',
        'src/app/server/static/navigation.json',
        2,
        { href: '/', label: 'Dashboard' },
      ],
      [
        'agent-desk:Setting/embeddings_model',
        'Setting',
        'embeddings_model',
        'src/app/settings.py',
        14,
        { key: 'embeddings_model', type: 'text', default: 'text-embedding-3-small' },
      ],
      [
        'agent-desk:Setting/mail_enabled',
        'Setting',
        'mail_enabled',
        'src/app/settings.py',
        4,
        { key: 'mail_enabled', type: 'toggle', default: false },
      ],
      [
        'agent-desk:Setting/mail_folder',
        'Setting',
        'mail_folder',
        'src/app/settings.py',
        13,
        { key: 'mail_folder', type: 'text', default: '' },
      ],
      [
        'agent-desk:Setting/memory_capture',
        'Setting',
        'memory_capture',
        'src/app/settings.py',
        5,
        { key: 'memory_capture', type: 'toggle', default: true },
      ],
    ])

    expect(result.edges.map((e) => [e.source, e.relation, e.target, e.evidence])).toEqual([
      [
        'agent-desk:Flow/app-shell',
        'contains',
        'agent-desk:FlowStep/assistant',
        ['agent-desk:frontend/src/App.tsx:12'],
      ],
      [
        'agent-desk:Flow/app-shell',
        'contains',
        'agent-desk:FlowStep/dashboard',
        ['agent-desk:frontend/src/App.tsx:13'],
      ],
      [
        'agent-desk:Flow/app-shell',
        'contains',
        'agent-desk:FlowStep/inbox',
        ['agent-desk:frontend/src/App.tsx:11'],
      ],
      [
        'agent-desk:Flow/app-shell',
        'contains',
        'agent-desk:FlowStep/marketplace',
        ['agent-desk:frontend/src/App.tsx:13'],
      ],
      [
        'agent-desk:FlowStep/assistant',
        'navigates_to',
        'agent-desk:Screen/assistant',
        ['agent-desk:frontend/src/App.tsx:12'],
      ],
      [
        'agent-desk:FlowStep/dashboard',
        'navigates_to',
        'agent-desk:Screen/root',
        ['agent-desk:frontend/src/App.tsx:13'],
      ],
      [
        'agent-desk:FlowStep/inbox',
        'navigates_to',
        'agent-desk:Screen/inbox',
        ['agent-desk:frontend/src/App.tsx:11'],
      ],
      [
        'agent-desk:FlowStep/marketplace',
        'navigates_to',
        'agent-desk:Screen/marketplace',
        ['agent-desk:frontend/src/App.tsx:13'],
      ],
      [
        'agent-desk:LoopStep/deskcheck',
        'step_of',
        'agent-desk:Flow/agent-loop',
        ['agent-desk:src/app/loop.py:9'],
      ],
      [
        'agent-desk:LoopStep/update',
        'step_of',
        'agent-desk:Flow/agent-loop',
        ['agent-desk:src/app/loop.py:10'],
      ],
      [
        'agent-desk:Route/GET:/agents/templates/thumb',
        'triggers',
        'agent-desk:Action/_agents_thumb_file',
        ['agent-desk:src/app/server/routes.py:18'],
      ],
      [
        'agent-desk:Route/GET:/agents/templates/',
        'contains',
        'agent-desk:Route/GET:/agents/templates/thumb',
        ['agent-desk:src/app/server/routes.py:17'],
      ],
      [
        'agent-desk:Route/GET:/agents/templates/',
        'triggers',
        'agent-desk:Action/_agents_thumb',
        ['agent-desk:src/app/server/routes.py:17'],
      ],
      [
        'agent-desk:Route/GET:/inbox',
        'renders',
        'agent-desk:Screen/inbox',
        ['agent-desk:src/app/server/routes.py:16'],
      ],
      [
        'agent-desk:Route/GET:/inbox',
        'triggers',
        'agent-desk:Action/_send_inbox',
        ['agent-desk:src/app/server/routes.py:16'],
      ],
      [
        'agent-desk:Route/GET:/',
        'renders',
        'agent-desk:Screen/root',
        ['agent-desk:src/app/server/routes.py:15'],
      ],
      [
        'agent-desk:Route/GET:/',
        'triggers',
        'agent-desk:Action/_send_index',
        ['agent-desk:src/app/server/routes.py:15'],
      ],
      [
        'agent-desk:Route/POST:/api/inbox/snooze',
        'triggers',
        'agent-desk:Action/_inbox_snooze',
        ['agent-desk:src/app/server/routes.py:22'],
      ],
    ])

    expect(result.summary).toEqual({
      routes: 5,
      screens: 4,
      actions: 5,
      settings: 4,
      preferences: 1,
      flows: 2,
      flowSteps: 4,
      loopSteps: 2,
      nodes: 27,
      edges: 18,
      issues: 0,
    })
    expect(result.issues).toEqual([])
  })

  it('loads into the graph store, which rejects a dangling edge', async () => {
    const result = await run({ exportDir: FIXTURE, commit: 'abc1234' })
    const store = new GraphStore(':memory:')
    try {
      const build = store.createBuild({
        builtAt: '2026-12-10T09:30:00.000Z',
        substrate: 'graphify-ts',
        repos: {
          'agent-desk': { commit: 'abc1234', exportedAt: '2026-12-10T09:30:00.000Z' },
        },
      })
      store.setCurrentBuild(build.id)
      store.writeGraph(build.id, result.nodes, result.edges)

      expect(store.stats().nodes.byKind).toEqual({
        Action: 5,
        Flow: 2,
        FlowStep: 4,
        LoopStep: 2,
        Preference: 1,
        Route: 5,
        Screen: 4,
        Setting: 4,
      })

      const dangling: Edge = {
        id: 'dangling',
        source: 'agent-desk:Screen/root',
        target: 'agent-desk:Screen/nowhere',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
      }
      expect(() => store.writeGraph(build.id, [], [dangling])).toThrow(DanglingEdgesError)
    } finally {
      store.close()
    }
  })
})
