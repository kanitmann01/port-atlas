import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { run } from './index.ts'
import { cleanupDirs, tempExport, writeFile } from './test-utils.ts'

afterEach(cleanupDirs)

/** A slice of agent-desk's frontend cut from the pinned export, with headers. */
const FIXTURE = fileURLToPath(
  new URL('../../../../test/fixtures/agent-desk-screens', import.meta.url),
)

/** The `contains` edges out of each Screen, as the file paths they reach. */
function screenFiles(edges: Array<{ source: string; relation: string; target: string }>) {
  const byScreen = new Map<string, string[]>()
  for (const edge of edges) {
    if (edge.relation !== 'contains' || !edge.source.startsWith('agent-desk:Screen/')) continue
    const screen = edge.source.slice('agent-desk:Screen/'.length)
    const file = edge.target.slice('agent-desk:File/'.length)
    byScreen.set(screen, [...(byScreen.get(screen) ?? []), file])
  }
  return Object.fromEntries([...byScreen.entries()].sort())
}

describe('the files that make up a screen', () => {
  it('links each screen to its entry file and the module it reaches', async () => {
    const result = await run({ sourceName: 'agent-desk', exportDir: FIXTURE, commit: 'abc1234' })

    expect(screenFiles(result.edges)).toEqual({
      agents: [
        'frontend/src/agents/AgentsApp.tsx',
        'frontend/src/agents/outcome.ts',
        'frontend/src/agents/roster/form.ts',
        'frontend/src/agents/roster/index.ts',
        'frontend/src/agents/types.ts',
      ],
      inbox: ['frontend/src/inbox/InboxApp.tsx', 'frontend/src/inbox/model.ts'],
      marketplace: [
        'frontend/src/marketplace/Catalog.tsx',
        'frontend/src/marketplace/MarketplaceApp.tsx',
      ],
      root: [
        'frontend/src/App.tsx',
        'frontend/src/agents/AgentsApp.tsx',
        'frontend/src/agents/outcome.ts',
        'frontend/src/agents/roster/form.ts',
        'frontend/src/agents/roster/index.ts',
        'frontend/src/agents/types.ts',
        'frontend/src/components/Button.tsx',
        'frontend/src/inbox/InboxApp.tsx',
        'frontend/src/inbox/model.ts',
        'frontend/src/marketplace/Catalog.tsx',
        'frontend/src/marketplace/MarketplaceApp.tsx',
        'frontend/src/settings/SettingsApp.tsx',
        'frontend/src/settings/router.ts',
        'frontend/src/settings/sections/Preferences.tsx',
        'frontend/src/settings/sections/preferenceChoices.ts',
      ],
      settings: [
        'frontend/src/settings/SettingsApp.tsx',
        'frontend/src/settings/router.ts',
        'frontend/src/settings/sections/Preferences.tsx',
        'frontend/src/settings/sections/preferenceChoices.ts',
      ],
    })
  })

  it('marks the edge parsed and cites the App.tsx branch line', async () => {
    const result = await run({ sourceName: 'agent-desk', exportDir: FIXTURE, commit: 'abc1234' })

    expect(
      result.edges.find(
        (edge) =>
          edge.id ===
          'agent-desk:Screen/agents|contains|agent-desk:File/frontend/src/agents/AgentsApp.tsx',
      ),
    ).toEqual({
      id: 'agent-desk:Screen/agents|contains|agent-desk:File/frontend/src/agents/AgentsApp.tsx',
      source: 'agent-desk:Screen/agents',
      target: 'agent-desk:File/frontend/src/agents/AgentsApp.tsx',
      relation: 'contains',
      props: {},
      provenance: 'parsed',
      evidence: ['agent-desk:frontend/src/App.tsx:23'],
    })
  })

  it('falls back to App.tsx only when the rendered component is declared there', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'frontend/src/App.tsx',
      [
        'function isDeskPath(pathname: string): boolean {',
        "  return pathname === '/desk'",
        '}',
        '',
        'function DeskApp() {',
        '  return null',
        '}',
        '',
        'export default function App() {',
        '  if (isDeskPath(pathname)) return <DeskApp />',
        '  return null',
        '}',
        '',
      ].join('\n'),
    )
    writeFile(
      exportDir,
      'src/nexuusbot/server/static/navigation.json',
      '[{"href": "/", "label": "Dashboard"}, {"href": "/desk", "label": "Desk"}]',
    )

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(screenFiles(result.edges)).toEqual({ desk: ['frontend/src/App.tsx'] })
    expect(result.issues).toEqual([])
  })

  it('reports a rendered component that is neither imported nor declared', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'frontend/src/App.tsx',
      [
        'function isGhostPath(pathname: string): boolean {',
        "  return pathname === '/ghost'",
        '}',
        '',
        'function DashboardApp() {',
        '  return null',
        '}',
        '',
        'export default function App() {',
        '  if (isGhostPath(pathname)) return <GhostApp />',
        '  return <DashboardApp />',
        '}',
        '',
      ].join('\n'),
    )
    writeFile(
      exportDir,
      'src/nexuusbot/server/static/navigation.json',
      '[{"href": "/", "label": "Dashboard"}, {"href": "/ghost", "label": "Ghost"}]',
    )

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(screenFiles(result.edges)).toEqual({ root: ['frontend/src/App.tsx'] })
    expect(result.issues).toEqual([
      {
        path: 'frontend/src/App.tsx',
        line: 10,
        message: 'Screen /ghost: GhostApp is neither imported nor declared in frontend/src/App.tsx',
      },
    ])
  })

  it('counts a screen whose entry file is missing as an issue and links nothing', async () => {
    const result = await run({ sourceName: 'agent-desk', exportDir: FIXTURE, commit: 'abc1234' })

    expect(result.issues).toEqual([
      {
        path: 'frontend/src/App.tsx',
        line: 26,
        message:
          'Screen /calendar: the entry file for CalendarApp (./calendar/CalendarApp) is missing from the export',
      },
    ])
    expect(result.edges.filter((edge) => edge.source === 'agent-desk:Screen/calendar')).toEqual([])
    expect(result.summary.issues).toBe(1)
  })
})
