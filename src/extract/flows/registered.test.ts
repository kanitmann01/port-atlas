import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSourceFlowsExtractor, createTargetFlowsExtractor } from './registered.ts'

const COMMIT = '4f1c2ab9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3'
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function exportDir(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-flows-'))
  dirs.push(root)
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, ...name.split('/'))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  return root
}

const MVP = [
  '# MVP',
  '',
  '## The eight steps',
  '',
  '1. Open the Dashboard to see the overview',
  '2. Open "Inbox" and read the buzz',
  '',
].join('\n')

const NAVIGATION = JSON.stringify([
  { href: '/', label: 'Dashboard' },
  { href: '/inbox', label: 'Inbox' },
])

const PRD = [
  '# PRD',
  '',
  '### S1. Inbox surface',
  '',
  '- R1.1 The Inbox lists messages',
  '- R1.2 The Dashboard summarises counts',
  '',
].join('\n')

const TICKET = [
  '# Flows in the build',
  '',
  '- [ ] The Dashboard opens',
  '- [ ] Inbox loads',
  '',
].join('\n')

const TODOS = ['# Dispatch', '', 'Work: #10 -> #11 -> #12 ships the chain', ''].join('\n')

const E2E = [
  "import { test } from '@playwright/test'",
  '',
  "test.describe('smoke', () => {",
  "  test('the Dashboard opens', async () => {})",
  "  test('Inbox lists messages', async () => {})",
  '})',
  '',
].join('\n')

const NORTH_STAR = [
  '# North Star',
  '',
  '| # | Statement |',
  '| --- | --- |',
  '| 1 | Surfacing the buzz everywhere |',
  '',
].join('\n')

describe('registered source flows extractor', () => {
  it('registers the MVP walk, PRD and ticket specs as criteria sources', async () => {
    const dir = exportDir({
      'MVP.md': MVP,
      'docs/PRD.md': PRD,
      'docs/tickets/group/68-tier-maps-live.md': TICKET,
      'src/app/server/static/navigation.json': NAVIGATION,
    })
    const extractor = createSourceFlowsExtractor('agent-desk')
    const result = await extractor.run({ exportDir: dir, commit: COMMIT })
    const flows = result.nodes.filter((node) => node.kind === 'Flow')
    expect(flows.map((node) => node.props.kind).sort()).toEqual([
      'mvp-walk',
      'prd-surfaces',
      'ticket-spec',
    ])
    expect(result.nodes.filter((node) => node.kind === 'FlowStep').length).toBeGreaterThanOrEqual(5)
    // Steps link to the screens they name exactly.
    expect(
      result.edges.some(
        (edge) => edge.relation === 'references' && edge.target === 'agent-desk:Screen/inbox',
      ),
    ).toBe(true)
    expect(result.summary.flows).toBe(3)
    expect(result.issues).toEqual([])
  })
})

describe('registered target flows extractor', () => {
  it('registers todos chains and e2e titles and never reads the north star', async () => {
    const dir = exportDir({
      'docs/engagement/todos.md': TODOS,
      'e2e/smoke.spec.ts': E2E,
      'docs/north-star-path.md': NORTH_STAR,
      'docs/north-star-evidence.md': NORTH_STAR,
    })
    const extractor = createTargetFlowsExtractor('nexuus-bot')
    const result = await extractor.run({ exportDir: dir, commit: COMMIT })
    const flows = result.nodes.filter((node) => node.kind === 'Flow')
    expect(flows.map((node) => node.props.kind).sort()).toEqual(['e2e-titles', 'todos-chain'])
    expect(flows.some((node) => node.props.kind === 'north-star')).toBe(false)
    expect(result.nodes.some((node) => node.id.includes('north-star'))).toBe(false)
    expect(result.summary.flows).toBe(2)
  })

  it('reports an unreadable document family as no flows, not a crash', async () => {
    const dir = exportDir({ 'README.md': '# nothing here\n' })
    const result = await createTargetFlowsExtractor('nexuus-bot').run({
      exportDir: dir,
      commit: COMMIT,
    })
    expect(result.nodes).toEqual([])
    expect(result.summary.flows).toBe(0)
  })
})

describe('the north star parser stays unregistered', () => {
  it('is not a registered extractor in the build pipeline', async () => {
    const { registeredExtractorsFor } = await import('../build.ts')
    const workspace = {
      config: {
        repositories: [
          { name: 'agent-desk', role: 'source' },
          { name: 'nexuus-bot', role: 'target' },
        ],
      },
    } as never
    const names = registeredExtractorsFor(workspace).map((extractor) => extractor.name)
    expect(names).not.toContain('north-star')
    expect(names.some((name) => name.includes('north'))).toBe(false)
  })
})
