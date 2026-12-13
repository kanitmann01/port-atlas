import { afterEach, describe, expect, it } from 'vitest'
import { run } from './index.ts'
import { cleanupDirs, tempExport, writeFile } from './test-utils.ts'

afterEach(cleanupDirs)

describe('the route table', () => {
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

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(
      result.nodes.filter((n) => n.kind === 'Route').map((n) => [n.id, n.kind, n.label, n.line]),
    ).toEqual([
      ['agent-desk:Route/GET:/', 'Route', 'GET /', 13],
      [
        'agent-desk:Route/GET:/agents/templates/:prefix:arg=rest',
        'Route',
        'GET /agents/templates/',
        15,
      ],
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

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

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

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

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

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(result.edges.filter((e) => e.relation === 'contains')).toEqual([
      {
        id: 'agent-desk:Route/GET:/wizard:prefix|contains|agent-desk:Route/GET:/wizard/start',
        source: 'agent-desk:Route/GET:/wizard:prefix',
        target: 'agent-desk:Route/GET:/wizard/start',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/app/server/routes.py:2'],
      },
    ])
  })

  it('contains only routes below a path segment boundary', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/server/routes.py',
      [
        'GET_ROUTES = (',
        '    Route("GET", "/api/plugins", "_plugins", prefix=True),',
        '    Route("GET", "/api/pluginsX", "_plugins_x"),',
        '    Route("GET", "/api/plugins/list", "_plugins_list"),',
        ')',
        '',
      ].join('\n'),
    )

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(
      result.edges.filter((e) => e.relation === 'contains').map((e) => [e.source, e.target]),
    ).toEqual([
      ['agent-desk:Route/GET:/api/plugins:prefix', 'agent-desk:Route/GET:/api/plugins/list'],
    ])
  })

  it('keeps two dispatch rows that share a method and a path', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/server/routes.py',
      [
        'POST_ROUTES = (',
        '    Route("POST", "/inbox/cards/", "_inbox_accept", prefix=True, arg="rest", suffix="/accept"),',
        '    Route("POST", "/inbox/cards/", "_inbox_snooze", prefix=True, arg="rest", suffix="/snooze"),',
        ')',
        '',
      ].join('\n'),
    )

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(result.nodes.map((n) => [n.id, n.kind, n.label])).toEqual([
      ['agent-desk:Action/_inbox_accept', 'Action', '_inbox_accept'],
      ['agent-desk:Action/_inbox_snooze', 'Action', '_inbox_snooze'],
      [
        'agent-desk:Route/POST:/inbox/cards/:prefix:arg=rest:suffix=/accept',
        'Route',
        'POST /inbox/cards/',
      ],
      [
        'agent-desk:Route/POST:/inbox/cards/:prefix:arg=rest:suffix=/snooze',
        'Route',
        'POST /inbox/cards/',
      ],
    ])
    expect(result.edges.map((e) => [e.source, e.relation, e.target])).toEqual([
      [
        'agent-desk:Route/POST:/inbox/cards/:prefix:arg=rest:suffix=/accept',
        'triggers',
        'agent-desk:Action/_inbox_accept',
      ],
      [
        'agent-desk:Route/POST:/inbox/cards/:prefix:arg=rest:suffix=/snooze',
        'triggers',
        'agent-desk:Action/_inbox_snooze',
      ],
    ])
  })

  it('cites the handler definition on the Action and the route row on its edge', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/handlers.py',
      ['class DashboardHandler:', '    def _send_inbox(self):', '        return None', ''].join(
        '\n',
      ),
    )
    writeFile(
      exportDir,
      'src/app/server/routes.py',
      ['GET_ROUTES = (', '    Route("GET", "/inbox", "_send_inbox"),', ')', ''].join('\n'),
    )

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(
      result.nodes.filter((n) => n.kind === 'Action').map((n) => [n.id, n.file, n.line]),
    ).toEqual([['agent-desk:Action/_send_inbox', 'src/app/handlers.py', 2]])
    expect(result.edges.filter((e) => e.relation === 'triggers').map((e) => e.evidence)).toEqual([
      ['agent-desk:src/app/server/routes.py:2'],
    ])
  })
})
