import { afterEach, describe, expect, it } from 'vitest'
import { run } from './index.ts'
import { cleanupDirs, tempExport, writeFile } from './test-utils.ts'

afterEach(cleanupDirs)

describe('the app shell', () => {
  it('navigates from the root screen to each surface a path predicate selects', async () => {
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

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(result.nodes.filter((n) => n.kind === 'Flow' || n.kind === 'FlowStep')).toEqual([])
    expect(
      result.edges
        .filter((e) => e.relation === 'navigates_to')
        .map((e) => [e.source, e.target, e.evidence]),
    ).toEqual([
      [
        'agent-desk:Screen/root',
        'agent-desk:Screen/assistant',
        ['agent-desk:frontend/src/App.tsx:12'],
      ],
      ['agent-desk:Screen/root', 'agent-desk:Screen/inbox', ['agent-desk:frontend/src/App.tsx:11']],
      [
        'agent-desk:Screen/root',
        'agent-desk:Screen/marketplace',
        ['agent-desk:frontend/src/App.tsx:13'],
      ],
      ['agent-desk:Screen/root', 'agent-desk:Screen/root', ['agent-desk:frontend/src/App.tsx:13']],
    ])
  })

  it('resolves a predicate that compares a module constant', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'frontend/src/App.tsx',
      [
        "import { isSettingsPath } from './settings/router'",
        '',
        'export default function App() {',
        '  const pathname = window.location.pathname',
        '  if (isSettingsPath(pathname)) return <SettingsApp />',
        '  return <DashboardApp />',
        '}',
        '',
      ].join('\n'),
    )
    writeFile(
      exportDir,
      'frontend/src/settings/router.ts',
      [
        "export const SETTINGS_PATH = '/settings'",
        '',
        'export function isSettingsPath(pathname: string): boolean {',
        '  return pathname === SETTINGS_PATH || pathname.startsWith(`${SETTINGS_PATH}/`)',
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
        '  {"href": "/settings", "label": "Settings"}',
        ']',
        '',
      ].join('\n'),
    )

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(
      result.edges.filter((e) => e.relation === 'navigates_to').map((e) => [e.source, e.target]),
    ).toEqual([
      ['agent-desk:Screen/root', 'agent-desk:Screen/root'],
      ['agent-desk:Screen/root', 'agent-desk:Screen/settings'],
    ])
  })
})
