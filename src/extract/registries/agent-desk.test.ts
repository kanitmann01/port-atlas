import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { DanglingEdgesError } from '../../core/graph/errors.ts'
import { GraphStore } from '../../core/graph/store.ts'
import type { Edge } from '../../shared/contracts.ts'
import { run } from './agent-desk.ts'

/** A small export sampled from agent-desk's registries, read-only. */
const FIXTURE = fileURLToPath(new URL('../../../test/fixtures/agent-desk-export', import.meta.url))

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.length = 0
})

function tempExport(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-desk-export-'))
  dirs.push(dir)
  return dir
}

function writeFile(root: string, path: string, content: string): void {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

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

describe('agent-desk registry adapter', () => {
  it('returns an empty graph for an empty export', async () => {
    const result = await run({ exportDir: tempExport(), commit: 'abc1234' })

    expect(result.nodes).toEqual([])
    expect(result.edges).toEqual([])
    expect(result.issues).toEqual([])
    expect(result.summary).toEqual(SUMMARY_ZERO)
  })

  it('emits one Screen per navigation entry with its href and label', async () => {
    const exportDir = tempExport()
    const navigation = [
      '[',
      '  {"href": "/", "label": "Dashboard", "icon": "M0"},',
      '  {"href": "/inbox", "label": "Inbox", "icon": "M1"}',
      ']',
      '',
    ].join('\n')
    writeFile(exportDir, 'src/app/server/static/navigation.json', navigation)

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(result.nodes).toEqual([
      {
        id: 'agent-desk:Screen/inbox',
        repo: 'agent-desk',
        kind: 'Screen',
        label: 'Inbox',
        file: 'src/app/server/static/navigation.json',
        line: 3,
        props: { href: '/inbox', label: 'Inbox' },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
      {
        id: 'agent-desk:Screen/root',
        repo: 'agent-desk',
        kind: 'Screen',
        label: 'Dashboard',
        file: 'src/app/server/static/navigation.json',
        line: 2,
        props: { href: '/', label: 'Dashboard' },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
    ])
    expect(result.summary.screens).toBe(2)
  })

  it('emits one Route per row of the route table with its citation', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/server/routes.py',
      [
        'from dataclasses import dataclass',
        '',
        '@dataclass(frozen=True)',
        'class Route:',
        '    method: str',
        '    path: str',
        '    handler: str',
        '    prefix: bool = False',
        '    arg: str = "none"',
        '    suffix: str = ""',
        '',
        'GET_ROUTES = (',
        '    Route("GET", "/", "_send_index"),',
        '    Route("GET", "/inbox", "_send_inbox"),',
        '    Route("GET", "/agents/templates/", "_agents_thumb", prefix=True, arg="rest"),',
        ')',
        'POST_ROUTES = (',
        '    Route("POST", "/api/inbox/snooze", "_inbox_snooze"),',
        ')',
        '',
      ].join('\n'),
    )

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(
      result.nodes.filter((n) => n.kind === 'Route').map((n) => [n.id, n.kind, n.label, n.line]),
    ).toEqual([
      ['agent-desk:Route/GET:/', 'Route', 'GET /', 13],
      ['agent-desk:Route/GET:/agents/templates/', 'Route', 'GET /agents/templates/', 15],
      ['agent-desk:Route/GET:/inbox', 'Route', 'GET /inbox', 14],
      ['agent-desk:Route/POST:/api/inbox/snooze', 'Route', 'POST /api/inbox/snooze', 18],
    ])
    expect(result.nodes.filter((n) => n.kind === 'Route').map((n) => n.props)).toEqual([
      { method: 'GET', path: '/', handler: '_send_index' },
      {
        method: 'GET',
        path: '/agents/templates/',
        handler: '_agents_thumb',
        prefix: true,
        arg: 'rest',
      },
      { method: 'GET', path: '/inbox', handler: '_send_inbox' },
      { method: 'POST', path: '/api/inbox/snooze', handler: '_inbox_snooze' },
    ])
    expect(result.summary.routes).toBe(4)
  })

  it('connects a page route to the screen it renders', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/server/routes.py',
      [
        'GET_ROUTES = (',
        '    Route("GET", "/", "_send_index"),',
        '    Route("GET", "/inbox", "_send_inbox"),',
        '    Route("POST", "/inbox", "_inbox_post"),',
        ')',
        '',
      ].join('\n'),
    )
    writeFile(
      exportDir,
      'src/app/server/static/navigation.json',
      [
        '[',
        '  {"href": "/", "label": "Dashboard"},',
        '  {"href": "/inbox", "label": "Inbox"}',
        ']',
        '',
      ].join('\n'),
    )

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(result.edges.filter((e) => e.relation === 'renders')).toEqual([
      {
        id: 'agent-desk:Route/GET:/inbox|renders|agent-desk:Screen/inbox',
        source: 'agent-desk:Route/GET:/inbox',
        target: 'agent-desk:Screen/inbox',
        relation: 'renders',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/app/server/routes.py:3'],
      },
      {
        id: 'agent-desk:Route/GET:/|renders|agent-desk:Screen/root',
        source: 'agent-desk:Route/GET:/',
        target: 'agent-desk:Screen/root',
        relation: 'renders',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/app/server/routes.py:2'],
      },
    ])
    // 2 renders edges plus one triggers edge per route row (3 rows).
    expect(result.summary.edges).toBe(5)
  })

  it('emits one Action per handler and a triggers edge from each route', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/server/routes.py',
      [
        'GET_ROUTES = (',
        '    Route("GET", "/inbox", "_send_inbox"),',
        ')',
        'POST_ROUTES = (',
        '    Route("POST", "/inbox/snooze", "_send_inbox"),',
        ')',
        '',
      ].join('\n'),
    )

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(result.nodes.filter((n) => n.kind === 'Action')).toEqual([
      {
        id: 'agent-desk:Action/_send_inbox',
        repo: 'agent-desk',
        kind: 'Action',
        label: '_send_inbox',
        file: 'src/app/server/routes.py',
        line: 2,
        props: {},
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
    ])
    expect(result.edges).toEqual([
      {
        id: 'agent-desk:Route/GET:/inbox|triggers|agent-desk:Action/_send_inbox',
        source: 'agent-desk:Route/GET:/inbox',
        target: 'agent-desk:Action/_send_inbox',
        relation: 'triggers',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/app/server/routes.py:2'],
      },
      {
        id: 'agent-desk:Route/POST:/inbox/snooze|triggers|agent-desk:Action/_send_inbox',
        source: 'agent-desk:Route/POST:/inbox/snooze',
        target: 'agent-desk:Action/_send_inbox',
        relation: 'triggers',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/app/server/routes.py:5'],
      },
    ])
    expect(result.summary.actions).toBe(1)
  })

  it('makes a prefix route contain the routes under its path', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/server/routes.py',
      [
        'GET_ROUTES = (',
        '    Route("GET", "/wizard", "_wizard", prefix=True),',
        '    Route("GET", "/wizard/start", "_wizard_start"),',
        '    Route("GET", "/widgets", "_widgets"),',
        ')',
        '',
      ].join('\n'),
    )

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(result.edges.filter((e) => e.relation === 'contains')).toEqual([
      {
        id: 'agent-desk:Route/GET:/wizard|contains|agent-desk:Route/GET:/wizard/start',
        source: 'agent-desk:Route/GET:/wizard',
        target: 'agent-desk:Route/GET:/wizard/start',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/app/server/routes.py:2'],
      },
    ])
  })

  it('emits a Setting per feature toggle with its default', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/settings.py',
      [
        'TOGGLES = {',
        '    "mail_enabled": False,  # off until the user turns it on',
        '    "memory_capture": True,',
        '}',
        '',
      ].join('\n'),
    )

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(result.nodes).toEqual([
      {
        id: 'agent-desk:Setting/mail_enabled',
        repo: 'agent-desk',
        kind: 'Setting',
        label: 'mail_enabled',
        file: 'src/app/settings.py',
        line: 2,
        props: { key: 'mail_enabled', type: 'toggle', default: false },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
      {
        id: 'agent-desk:Setting/memory_capture',
        repo: 'agent-desk',
        kind: 'Setting',
        label: 'memory_capture',
        file: 'src/app/settings.py',
        line: 3,
        props: { key: 'memory_capture', type: 'toggle', default: true },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
    ])
    expect(result.summary.settings).toBe(2)
  })

  it('emits a text Setting per text key, resolving a module constant', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/settings.py',
      [
        'EMBEDDINGS_MODEL_DEFAULT = "text-embedding-3-small"',
        'TEXT_KEYS = {',
        '    "mail_folder": "",',
        '    "embeddings_model": EMBEDDINGS_MODEL_DEFAULT,',
        '}',
        '',
      ].join('\n'),
    )

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(result.nodes).toEqual([
      {
        id: 'agent-desk:Setting/embeddings_model',
        repo: 'agent-desk',
        kind: 'Setting',
        label: 'embeddings_model',
        file: 'src/app/settings.py',
        line: 4,
        props: { key: 'embeddings_model', type: 'text', default: 'text-embedding-3-small' },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
      {
        id: 'agent-desk:Setting/mail_folder',
        repo: 'agent-desk',
        kind: 'Setting',
        label: 'mail_folder',
        file: 'src/app/settings.py',
        line: 3,
        props: { key: 'mail_folder', type: 'text', default: '' },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
    ])
  })

  it('emits a Preference per choice list with its options', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/settings.py',
      [
        'CHOICES = {',
        '    "daily_cap": [3, 1, 0],  # notifications per day',
        '    "agent_loop_minutes": [60, 30, 240, 0],',
        '}',
        '',
      ].join('\n'),
    )

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(result.nodes).toEqual([
      {
        id: 'agent-desk:Preference/agent_loop_minutes',
        repo: 'agent-desk',
        kind: 'Preference',
        label: 'agent_loop_minutes',
        file: 'src/app/settings.py',
        line: 3,
        props: { key: 'agent_loop_minutes', options: [60, 30, 240, 0] },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
      {
        id: 'agent-desk:Preference/daily_cap',
        repo: 'agent-desk',
        kind: 'Preference',
        label: 'daily_cap',
        file: 'src/app/settings.py',
        line: 2,
        props: { key: 'daily_cap', options: [3, 1, 0] },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
    ])
    expect(result.summary.preferences).toBe(2)
  })

  it('emits a LoopStep per registered step, ordered in the agent loop flow', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/loop.py',
      [
        'STEP_ORDER_DESKCHECK = 100',
        'STEPS = []',
        '',
        'def register_step(step):',
        '    STEPS.append(step)',
        '',
        'register_step(Step(name="deskcheck", order=STEP_ORDER_DESKCHECK))',
        'register_step(Step(name="update", order=800))',
        '',
      ].join('\n'),
    )

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(result.nodes).toEqual([
      {
        id: 'agent-desk:Flow/agent-loop',
        repo: 'agent-desk',
        kind: 'Flow',
        label: 'Agent loop pass',
        file: 'src/app/loop.py',
        line: 7,
        props: {},
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
      {
        id: 'agent-desk:LoopStep/deskcheck',
        repo: 'agent-desk',
        kind: 'LoopStep',
        label: 'deskcheck',
        file: 'src/app/loop.py',
        line: 7,
        props: { name: 'deskcheck', order: 100 },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
      {
        id: 'agent-desk:LoopStep/update',
        repo: 'agent-desk',
        kind: 'LoopStep',
        label: 'update',
        file: 'src/app/loop.py',
        line: 8,
        props: { name: 'update', order: 800 },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
    ])
    expect(result.edges).toEqual([
      {
        id: 'agent-desk:LoopStep/deskcheck|step_of|agent-desk:Flow/agent-loop',
        source: 'agent-desk:LoopStep/deskcheck',
        target: 'agent-desk:Flow/agent-loop',
        relation: 'step_of',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/app/loop.py:7'],
      },
      {
        id: 'agent-desk:LoopStep/update|step_of|agent-desk:Flow/agent-loop',
        source: 'agent-desk:LoopStep/update',
        target: 'agent-desk:Flow/agent-loop',
        relation: 'step_of',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/app/loop.py:8'],
      },
    ])
    expect(result.summary.loopSteps).toBe(2)
    expect(result.summary.flows).toBe(1)
  })

  it('turns the app shell path predicates into navigation steps', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'frontend/src/App.tsx',
      [
        "import { isAssistantPath } from './assistant/AssistantApp'",
        "import { isInboxPath } from './inbox/InboxApp'",
        "import { useState } from 'react'",
        '',
        'function isMarketplacePath(pathname: string): boolean {',
        "  return pathname === '/marketplace' || pathname.startsWith('/marketplace/')",
        '}',
        '',
        'export default function App() {',
        '  const [pathname] = useState(() => window.location.pathname)',
        '  if (isInboxPath(pathname)) return <InboxApp />',
        '  if (isAssistantPath(pathname)) return <AssistantApp />',
        '  return isMarketplacePath(pathname) ? <MarketplaceApp /> : <DashboardApp />',
        '}',
        '',
      ].join('\n'),
    )
    writeFile(
      exportDir,
      'frontend/src/inbox/InboxApp.tsx',
      [
        'export function isInboxPath(pathname: string): boolean {',
        "  return pathname === '/inbox' || pathname.startsWith('/inbox/')",
        '}',
        '',
      ].join('\n'),
    )
    writeFile(
      exportDir,
      'frontend/src/assistant/AssistantApp.tsx',
      [
        'export function isAssistantPath(pathname: string): boolean {',
        "  return pathname === '/assistant'",
        '}',
        '',
      ].join('\n'),
    )
    writeFile(
      exportDir,
      'src/app/server/static/navigation.json',
      [
        '[',
        '  {"href": "/", "label": "Dashboard"},',
        '  {"href": "/inbox", "label": "Inbox"},',
        '  {"href": "/assistant", "label": "Assistant"},',
        '  {"href": "/marketplace", "label": "Plugins"}',
        ']',
        '',
      ].join('\n'),
    )

    const result = await run({ exportDir, commit: 'abc1234' })

    expect(
      result.nodes
        .filter((n) => n.kind === 'Flow' || n.kind === 'FlowStep')
        .map((n) => [n.id, n.kind, n.label, n.line, n.props]),
    ).toEqual([
      ['agent-desk:Flow/app-shell', 'Flow', 'App shell routing', 11, {}],
      [
        'agent-desk:FlowStep/assistant',
        'FlowStep',
        'Assistant',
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
        13,
        { path: '/', component: 'DashboardApp', order: 4, branch: 'default' },
      ],
      [
        'agent-desk:FlowStep/inbox',
        'FlowStep',
        'Inbox',
        11,
        { predicate: 'isInboxPath', path: '/inbox', component: 'InboxApp', order: 1, branch: 'if' },
      ],
      [
        'agent-desk:FlowStep/marketplace',
        'FlowStep',
        'Marketplace',
        13,
        {
          predicate: 'isMarketplacePath',
          path: '/marketplace',
          component: 'MarketplaceApp',
          order: 3,
          branch: 'ternary',
        },
      ],
    ])
    expect(
      result.edges
        .filter((e) => e.relation === 'contains' || e.relation === 'navigates_to')
        .map((e) => [e.source, e.relation, e.target]),
    ).toEqual([
      ['agent-desk:Flow/app-shell', 'contains', 'agent-desk:FlowStep/assistant'],
      ['agent-desk:Flow/app-shell', 'contains', 'agent-desk:FlowStep/dashboard'],
      ['agent-desk:Flow/app-shell', 'contains', 'agent-desk:FlowStep/inbox'],
      ['agent-desk:Flow/app-shell', 'contains', 'agent-desk:FlowStep/marketplace'],
      ['agent-desk:FlowStep/assistant', 'navigates_to', 'agent-desk:Screen/assistant'],
      ['agent-desk:FlowStep/dashboard', 'navigates_to', 'agent-desk:Screen/root'],
      ['agent-desk:FlowStep/inbox', 'navigates_to', 'agent-desk:Screen/inbox'],
      ['agent-desk:FlowStep/marketplace', 'navigates_to', 'agent-desk:Screen/marketplace'],
    ])
    expect(result.summary.flows).toBe(1)
    expect(result.summary.flowSteps).toBe(4)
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

  it('reports a missing Python interpreter instead of throwing', async () => {
    const exportDir = tempExport()
    writeFile(exportDir, 'src/app/settings.py', 'TOGGLES = {}\n')
    const originalPath = process.env.PATH
    const emptyDir = tempExport()
    process.env.PATH = emptyDir
    try {
      const result = await run({ exportDir, commit: 'abc1234' })

      expect(result.issues).toEqual([
        {
          path: 'python3',
          message:
            'No Python interpreter found on PATH (tried python3 and python); install Python 3 to parse the Python registries',
        },
      ])
      expect(result.nodes).toEqual([])
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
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
