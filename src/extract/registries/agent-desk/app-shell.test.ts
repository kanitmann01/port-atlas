import { afterEach, describe, expect, it } from 'vitest'
import { run } from './index.ts'
import { cleanupDirs, tempExport, writeFile } from './test-utils.ts'

afterEach(cleanupDirs)

describe('the app shell', () => {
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
})
