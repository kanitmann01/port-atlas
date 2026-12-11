import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { DanglingEdgesError } from '../../../core/graph/errors.ts'
import { GraphStore } from '../../../core/graph/store.ts'
import { type Edge, edgeSchema, nodeSchema } from '../../../shared/contracts.ts'
import { KIND, NAME, REPO, run } from './index.ts'
import { cleanupDirs, substrateFile, tempExport, writeFile } from './test-utils.ts'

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
  modules: 0,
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

  it('emits records the shared contracts accept', async () => {
    const result = await run({ exportDir: FIXTURE, commit: 'abc1234' })

    expect(
      result.nodes.filter((node) => !nodeSchema.safeParse(node).success).map((node) => node.id),
    ).toEqual([])
    expect(
      result.edges.filter((edge) => !edgeSchema.safeParse(edge).success).map((edge) => edge.id),
    ).toEqual([])
  })

  it('sanitises ids and labels the contracts reject and deduplicates screens', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/settings.py',
      ['TOGGLES = {', '    "my key": True,', '}', ''].join('\n'),
    )
    writeFile(
      exportDir,
      'src/app/server/static/navigation.json',
      [
        '[',
        '  {"href": "/inbox", "label": ""},',
        '  {"href": "/inbox/", "label": "Inbox with slash"}',
        ']',
        '',
      ].join('\n'),
    )

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(result.nodes.map((n) => [n.id, n.label])).toEqual([
      ['agent-desk:Screen/inbox', '/inbox'],
      ['agent-desk:Setting/my-key', 'my key'],
    ])
    expect(result.nodes.filter((node) => !nodeSchema.safeParse(node).success)).toEqual([])
  })

  it('keeps the rest of the export when a registry value is not JSON', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/settings.py',
      ['TOGGLES = {', '    "weird": {1, 2},', '    "fine": True,', '}', ''].join('\n'),
    )
    writeFile(exportDir, 'src/bad.py', 'x = 1\ndef broken(\n')

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(result.nodes.map((n) => [n.id, n.props])).toEqual([
      ['agent-desk:Setting/fine', { key: 'fine', type: 'toggle', default: true }],
      ['agent-desk:Setting/weird', { key: 'weird', type: 'toggle', expression: '{1, 2}' }],
    ])
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]?.path).toBe('src/bad.py')
    expect(result.issues[0]?.line).toBe(2)
    expect(result.issues[0]?.message).not.toContain(exportDir)
  })

  it('identifies itself with the exported extractor constants', async () => {
    const result = await run({ exportDir: FIXTURE, commit: 'abc1234' })

    expect([...new Set(result.nodes.map((n) => n.extractor))]).toEqual([NAME])
    expect([...new Set(result.nodes.map((n) => n.repo))]).toEqual([REPO])
    expect(KIND).toBe('registry')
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
    // extra toggle, a shell branch, and a manifest that cannot be read.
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

    // The graph inventory: which nodes exist and how they connect. The
    // per-family tests pin each node's label, citation and attributes.
    expect(result.nodes.map((n) => [n.id, n.kind])).toEqual([
      ['agent-desk:Action/_agents_thumb', 'Action'],
      ['agent-desk:Action/_agents_thumb_file', 'Action'],
      ['agent-desk:Action/_inbox_snooze', 'Action'],
      ['agent-desk:Action/_send_inbox', 'Action'],
      ['agent-desk:Action/_send_index', 'Action'],
      ['agent-desk:LoopStep/deskcheck', 'LoopStep'],
      ['agent-desk:LoopStep/update', 'LoopStep'],
      ['agent-desk:Module/agent-loop', 'Module'],
      ['agent-desk:Preference/daily_cap', 'Preference'],
      ['agent-desk:Route/GET:/', 'Route'],
      ['agent-desk:Route/GET:/agents/templates/:prefix:arg=rest', 'Route'],
      ['agent-desk:Route/GET:/agents/templates/thumb', 'Route'],
      ['agent-desk:Route/GET:/inbox', 'Route'],
      ['agent-desk:Route/POST:/api/inbox/snooze', 'Route'],
      ['agent-desk:Screen/assistant', 'Screen'],
      ['agent-desk:Screen/inbox', 'Screen'],
      ['agent-desk:Screen/marketplace', 'Screen'],
      ['agent-desk:Screen/root', 'Screen'],
      ['agent-desk:Setting/embeddings_model', 'Setting'],
      ['agent-desk:Setting/mail_enabled', 'Setting'],
      ['agent-desk:Setting/mail_folder', 'Setting'],
      ['agent-desk:Setting/memory_capture', 'Setting'],
    ])

    expect(result.edges.map((e) => [e.source, e.relation, e.target])).toEqual([
      ['agent-desk:File/src/app/settings.py', 'contains', 'agent-desk:Preference/daily_cap'],
      ['agent-desk:File/src/app/settings.py', 'contains', 'agent-desk:Setting/embeddings_model'],
      ['agent-desk:File/src/app/settings.py', 'contains', 'agent-desk:Setting/mail_enabled'],
      ['agent-desk:File/src/app/settings.py', 'contains', 'agent-desk:Setting/mail_folder'],
      ['agent-desk:File/src/app/settings.py', 'contains', 'agent-desk:Setting/memory_capture'],
      ['agent-desk:LoopStep/deskcheck', 'step_of', 'agent-desk:Module/agent-loop'],
      ['agent-desk:LoopStep/update', 'step_of', 'agent-desk:Module/agent-loop'],
      ['agent-desk:Module/agent-loop', 'contains', 'agent-desk:LoopStep/deskcheck'],
      ['agent-desk:Module/agent-loop', 'contains', 'agent-desk:LoopStep/update'],
      [
        'agent-desk:Route/GET:/agents/templates/:prefix:arg=rest',
        'contains',
        'agent-desk:Route/GET:/agents/templates/thumb',
      ],
      [
        'agent-desk:Route/GET:/agents/templates/:prefix:arg=rest',
        'triggers',
        'agent-desk:Action/_agents_thumb',
      ],
      [
        'agent-desk:Route/GET:/agents/templates/thumb',
        'triggers',
        'agent-desk:Action/_agents_thumb_file',
      ],
      ['agent-desk:Route/GET:/inbox', 'renders', 'agent-desk:Screen/inbox'],
      ['agent-desk:Route/GET:/inbox', 'triggers', 'agent-desk:Action/_send_inbox'],
      ['agent-desk:Route/GET:/', 'renders', 'agent-desk:Screen/root'],
      ['agent-desk:Route/GET:/', 'triggers', 'agent-desk:Action/_send_index'],
      ['agent-desk:Route/POST:/api/inbox/snooze', 'triggers', 'agent-desk:Action/_inbox_snooze'],
      ['agent-desk:Screen/assistant', 'contains', 'agent-desk:File/frontend/src/App.tsx'],
      [
        'agent-desk:Screen/assistant',
        'contains',
        'agent-desk:File/frontend/src/assistant/AssistantApp.tsx',
      ],
      [
        'agent-desk:Screen/assistant',
        'contains',
        'agent-desk:File/frontend/src/inbox/InboxApp.tsx',
      ],
      ['agent-desk:Screen/inbox', 'contains', 'agent-desk:File/frontend/src/App.tsx'],
      [
        'agent-desk:Screen/inbox',
        'contains',
        'agent-desk:File/frontend/src/assistant/AssistantApp.tsx',
      ],
      ['agent-desk:Screen/inbox', 'contains', 'agent-desk:File/frontend/src/inbox/InboxApp.tsx'],
      ['agent-desk:Screen/marketplace', 'contains', 'agent-desk:File/frontend/src/App.tsx'],
      [
        'agent-desk:Screen/marketplace',
        'contains',
        'agent-desk:File/frontend/src/assistant/AssistantApp.tsx',
      ],
      [
        'agent-desk:Screen/marketplace',
        'contains',
        'agent-desk:File/frontend/src/inbox/InboxApp.tsx',
      ],
      ['agent-desk:Screen/root', 'contains', 'agent-desk:File/frontend/src/App.tsx'],
      [
        'agent-desk:Screen/root',
        'contains',
        'agent-desk:File/frontend/src/assistant/AssistantApp.tsx',
      ],
      ['agent-desk:Screen/root', 'contains', 'agent-desk:File/frontend/src/inbox/InboxApp.tsx'],
      ['agent-desk:Screen/root', 'navigates_to', 'agent-desk:Screen/assistant'],
      ['agent-desk:Screen/root', 'navigates_to', 'agent-desk:Screen/inbox'],
      ['agent-desk:Screen/root', 'navigates_to', 'agent-desk:Screen/marketplace'],
      ['agent-desk:Screen/root', 'navigates_to', 'agent-desk:Screen/root'],
    ])

    expect(result.summary).toEqual({
      routes: 5,
      screens: 4,
      actions: 5,
      settings: 4,
      preferences: 1,
      modules: 1,
      loopSteps: 2,
      nodes: 22,
      edges: 33,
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
      // The registry edges name File nodes the substrate produces; this unit
      // test loads them itself because no substrate runs here.
      const files = [
        'frontend/src/App.tsx',
        'frontend/src/assistant/AssistantApp.tsx',
        'frontend/src/inbox/InboxApp.tsx',
        'src/app/settings.py',
      ].map((path) => substrateFile(path))
      store.writeGraph(build.id, [...result.nodes, ...files], result.edges)

      expect(store.stats().nodes.byKind).toEqual({
        Action: 5,
        File: 4,
        LoopStep: 2,
        Module: 1,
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
