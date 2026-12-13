#!/usr/bin/env node
// The real-render check: build the console, prepare a workspace, serve the
// console, open it in Chromium at three sizes, visit every destination and the
// overlays, and write screenshots to .cache/render/<width>x<height>/.
//
//   pnpm render:check                     fixture workspace (throwaway repos)
//   node scripts/render-check.mjs --workspace .cache/live
//                                         an existing workspace (the real repos)
//
// It exits non-zero on a page error, a console error, a failed request or a
// missing console root. It does not run in CI; issue #28 decides that.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { EventLog } from '../src/core/events/log.ts'
import { GraphStore } from '../src/core/graph/store.ts'
import { JobStore } from '../src/core/jobs/store.ts'
import { saveFlow } from '../src/core/registry/flows.ts'
import { savePortItem } from '../src/core/registry/items.ts'
import { writeProposalFixture } from '../src/core/review/fixture.test-utils.ts'
import { DB_FILE, initWorkspace, loadWorkspace } from '../src/core/workspace/config.ts'
import { buildGraph } from '../src/extract/build.ts'
import { statusReport } from '../src/extract/status.ts'
import { defaultConsoleDir, packageVersion } from '../src/server/paths.ts'
import { startServer } from '../src/server/serve.ts'
import { createSeam, git } from '../src/testing/workspace-fixture.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const renderDir = join(root, '.cache', 'render')

const SIZES = [
  { width: 900, height: 600 },
  { width: 1280, height: 800 },
  { width: 1600, height: 1000 },
]

const DESTINATIONS = [
  { id: 'overview', label: 'Overview' },
  { id: 'items', label: 'Items' },
  { id: 'board', label: 'Board' },
  { id: 'map', label: 'Port map' },
  { id: 'flows', label: 'Flows' },
  { id: 'checklist', label: 'Checklist' },
  { id: 'tickets', label: 'Tickets' },
  { id: 'review', label: 'Review' },
  { id: 'runs', label: 'Runs' },
]

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status ?? 'no status'}`)
  }
}

function buildConsole() {
  if (process.argv.includes('--skip-console-build')) return
  const vite = join(root, 'node_modules', 'vite', 'bin', 'vite.js')
  run(process.execPath, [vite, 'build', '--config', 'console/vite.config.ts'])
}

const PROOF_ITEM_ID = 'F-901'

/**
 * Seed one item with approved criteria and a returned proof (an unapproved
 * exception and leanness breach), so the render check can open its proof
 * detail from the Board. The fixture has no items of its own; without this
 * seed there would be no card to open. Ticket #96.
 */
function seedProofItem(workspace) {
  const at = '2026-12-13T00:00:00.000Z'
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id: PROOF_ITEM_ID,
    title: 'Zoom follows the pointer',
    area: 'Canvas',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [{ number: 260, kind: 'pr' }],
    criteria: {
      revision: 1,
      entries: [
        {
          id: 'zoom-follows-pointer',
          tier: 'tier2',
          currentBehaviour: 'Zoom centres on the canvas centre',
          expectedBehaviour: 'Zoom centres on the pointer',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
      advisorNotes: [],
      approval: { revision: 1, by: 'owner', at },
    },
    proof: {
      behaviourChecks: [
        { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260 test output' },
      ],
      tiers: ['tier0', 'tier1', 'tier2', 'tier3'].map((tier) => ({
        tier,
        outcome: 'matched',
        sourcePointer: `agent-desk:${tier}`,
        targetPointer: `nexuus-bot:${tier}`,
      })),
      exceptions: [
        {
          tier: 'tier2',
          sourceBehaviour: 'old wording',
          targetDifference: 'new wording',
          reason: 'localise',
        },
      ],
      leanness: { singleUseHelpers: ['zoom-helper'], productionLoc: 10, testLoc: 5 },
    },
  })
}

/**
 * Seed the review queue (ticket #97): two pending proposals with evidence
 * and one item whose criteria gate blocks on a pending advisor note, so
 * the Review capture shows the decision queue and the advisor index
 * populated instead of an empty state.
 */
function seedReviewQueue(workspace) {
  const runId = 'run-20261213T100000Z-render'
  writeProposalFixture(workspace.cacheDir, {
    runId,
    id: 'P-001',
    kind: 'feature',
    createdAt: '2026-12-13T10:00:00.000Z',
    title: 'Ask panel for zoom',
    confidence: 0.8,
    rationale: 'The slice shows one window that draws its panels.',
  })
  writeProposalFixture(workspace.cacheDir, {
    runId,
    id: 'P-002',
    kind: 'ontology',
    createdAt: '2026-12-13T10:00:00.000Z',
    types: [{ name: 'Screen', definition: 'A product surface' }],
    relations: [],
  })
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id: 'F-902',
    title: 'Pan keeps the pointer anchored',
    area: 'Canvas',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [{ number: 261, kind: 'pr' }],
    criteria: {
      revision: 1,
      entries: [
        {
          id: 'pan-follows-pointer',
          tier: 'tier2',
          currentBehaviour: 'Pan centres on the canvas centre',
          expectedBehaviour: 'Pan follows the pointer',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
      advisorNotes: [{ id: 'note-1', text: 'watch the pan race' }],
    },
  })
}

/**
 * Seed recorded event history (ticket #31) so the Overview scope and burn
 * charts render with points: one leaf item moves waiting, in progress,
 * being checked, then done, and one swarm run records token usage.
 */
function seedChartHistory(workspace) {
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id: 'F-903',
    title: 'Zoom keyboard shortcut',
    area: 'Canvas',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
  })
  const log = new EventLog(join(workspace.registryDir, 'events.jsonl'))
  const day = (n) => `2026-12-${String(n).padStart(2, '0')}T00:00:00.000Z`
  log.append({ kind: 'queue.enqueued', subjectId: 'F-903', actor: 'owner', time: day(1) })
  log.append({ kind: 'queue.assigned', subjectId: 'F-903', actor: 'agent-a', time: day(2) })
  log.append({
    kind: 'board.returned',
    subjectId: 'F-903',
    actor: 'agent-a',
    time: day(3),
    after: { failedChecks: [], exceptions: 0 },
  })
  log.append({ kind: 'queue.enqueued', subjectId: 'F-901', actor: 'owner', time: day(4) })
  log.append({ kind: 'board.doneConfirmed', subjectId: 'F-903', actor: 'owner', time: day(5) })
  log.append({
    kind: 'run.finished',
    subjectId: 'run-render-chart',
    actor: 'swarm',
    time: day(6),
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 1234 },
  })
}

/**
 * Seed one pending cross-mapping proposal and one accepted flow (ticket #18),
 * so the Review capture shows the source-versus-target summary and the Flows
 * capture shows confirmed provenance beside the parsed fixture flows.
 */
function seedCrossMapping(workspace) {
  writeProposalFixture(workspace.cacheDir, {
    runId: 'run-20261213T110000Z-render',
    id: 'P-001',
    kind: 'ports_to',
    createdAt: '2026-12-13T11:00:00.000Z',
    item: PROOF_ITEM_ID,
    title: 'Cross-mapping for the zoom item',
    content: {
      itemId: PROOF_ITEM_ID,
      conformance: [
        {
          tier: 'tier2',
          outcome: 'matched',
          sourcePointer: 'agent-desk:File/zoom.py',
          targetPointer: 'nexuus-bot:File/zoom.ts',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
      trackedBy: [{ number: 18, kind: 'issue' }],
    },
  })
  saveFlow(workspace.registryDir, {
    schemaVersion: 1,
    id: 'agent-desk:Flow/accepted-zoom',
    name: 'Zoom by pointer (accepted proposal)',
    kind: 'ticket-spec',
    sourceDocument: { repository: 'agent-desk', path: 'MVP.md', startLine: 1, endLine: 2 },
    provenance: 'confirmed',
    steps: [
      {
        index: 1,
        text: 'Move the pointer over the canvas',
        evidence: { repository: 'agent-desk', path: 'MVP.md', startLine: 1, endLine: 2 },
        mentions: [],
      },
    ],
  })
}

/**
 * Seed one capability chain (ticket 122) so the capability entry and one
 * drill-down hop render in the captures: capability to screen to file.
 */
function seedPortMapCapability(workspace) {
  const store = new GraphStore(join(workspace.cacheDir, DB_FILE))
  try {
    const build = store.currentBuild()
    if (build === null) throw new Error('the fixture build did not become current')
    const node = (partial) => ({
      props: {},
      provenance: 'parsed',
      extractor: 'fixture',
      ...partial,
    })
    store.writeGraph(
      build.id,
      [
        node({
          id: 'agent-desk:Capability/inbox',
          repo: 'agent-desk',
          kind: 'Capability',
          label: 'inbox',
          props: { tier: 'tier0', section: 'inbox', counterpart: 'unknown' },
        }),
        node({
          id: 'agent-desk:Screen/inbox',
          repo: 'agent-desk',
          kind: 'Screen',
          label: 'Inbox',
          props: { href: '/inbox', label: 'Inbox' },
        }),
        node({
          id: 'agent-desk:File/src/render-inbox.ts',
          repo: 'agent-desk',
          kind: 'File',
          label: 'render-inbox.ts',
          file: 'src/render-inbox.ts',
        }),
        node({
          id: 'agent-desk:Action/_render_inbox_fetch',
          repo: 'agent-desk',
          kind: 'Action',
          label: '_render_inbox_fetch',
          file: 'src/render-inbox.ts',
        }),
      ],
      [
        {
          id: 'agent-desk:Capability/inbox|contains|agent-desk:Screen/inbox',
          source: 'agent-desk:Capability/inbox',
          target: 'agent-desk:Screen/inbox',
          relation: 'contains',
          props: { tier: 'tier0' },
          provenance: 'parsed',
          evidence: ['agent-desk:src/render-inbox.ts:1'],
        },
        {
          id: 'agent-desk:Screen/inbox|contains|agent-desk:File/src/render-inbox.ts',
          source: 'agent-desk:Screen/inbox',
          target: 'agent-desk:File/src/render-inbox.ts',
          relation: 'contains',
          props: {},
          provenance: 'parsed',
          evidence: ['agent-desk:src/render-inbox.ts:1'],
        },
        {
          id: 'agent-desk:Screen/inbox|triggers|agent-desk:Action/_render_inbox_fetch',
          source: 'agent-desk:Screen/inbox',
          target: 'agent-desk:Action/_render_inbox_fetch',
          relation: 'triggers',
          props: {},
          provenance: 'parsed',
          evidence: ['agent-desk:src/render-inbox.ts:1'],
        },
      ],
    )
  } finally {
    store.close()
  }
}

/** A fixture workspace with a graph, a stale commit, and a breakable stub. */
async function prepareFixture() {
  const seam = createSeam()
  await initWorkspace({
    root: seam.workspace,
    source: seam.source,
    target: seam.target,
    owner: 'kanitmann01',
  })
  const workspace = loadWorkspace(seam.workspace)
  await buildGraph({ workspace, env: seam.env })
  // One commit after the build: the banner now has a built and a current pin.
  git(seam.source, 'commit', '--allow-empty', '-q', '-m', 'move the source')
  seedProofItem(workspace)
  seedReviewQueue(workspace)
  seedChartHistory(workspace)
  seedCrossMapping(workspace)
  seedPortMapCapability(workspace)
  return { seam, workspace, env: seam.env }
}

/** Insert a running job that started long enough ago to show in the tray. */
function seedRunningJob(workspace) {
  const store = new JobStore(join(workspace.cacheDir, DB_FILE))
  try {
    const job = store.create({ name: 'Build graph', type: 'build', startedBy: 'command' })
    store.update(job.id, {
      state: 'running',
      startedAt: new Date(Date.now() - 31_000).toISOString(),
      phase: 'Extracting agent-desk',
      done: 3,
      total: 6,
    })
  } finally {
    store.close()
  }
}

/** The nine destinations, in rail order. */
async function captureDestinations(page, rail, shot) {
  for (const destination of DESTINATIONS) {
    await rail.getByRole('button', { name: new RegExp(`^${destination.label}`) }).click()
    await page
      .getByRole('heading', { level: 1, name: destination.label })
      .waitFor({ timeout: 10000 })
    await page.mouse.move(0, 0)
    await page.waitForTimeout(60)
    await shot(destination.id)
  }
}

/** The Port map, once: the same list at each density and with a filter set. */
async function capturePortMapStates(page, rail, shot) {
  await rail.getByRole('button', { name: /^Port map/ }).click()
  await page.getByRole('listbox', { name: 'Port map nodes' }).waitFor({ timeout: 10000 })
  // The capability entry and one drill-down hop (ticket 122), every size.
  await page
    .getByText(/^\d+ capabilit(?:y|ies)$/)
    .first()
    .waitFor({ timeout: 10000 })
  await page.mouse.move(0, 0)
  await page.waitForTimeout(60)
  await shot('map-capabilities')
  await page.locator('[role="option"] button').first().click()
  await page.getByRole('navigation', { name: 'Breadcrumb' }).waitFor({ timeout: 10000 })
  await page.getByRole('heading', { name: 'Inside this node' }).waitFor({ timeout: 10000 })
  await page.mouse.move(0, 0)
  await page.waitForTimeout(60)
  await shot('map-drilldown')
  await page.getByRole('button', { name: /Back to list/ }).click()
  await page.getByRole('listbox', { name: 'Port map nodes' }).waitFor({ timeout: 10000 })
  // The canvas over the same filtered set (ticket 5), every size.
  await page.getByRole('button', { name: 'Canvas', exact: true }).click()
  await page.getByRole('application', { name: 'Port map canvas' }).waitFor({ timeout: 10000 })
  await page.locator('.react-flow__node').first().waitFor({ timeout: 10000 })
  await page.mouse.move(0, 0)
  await page.waitForTimeout(60)
  await shot('map-canvas')
  await page.getByRole('button', { name: 'List', exact: true }).click()
  await page.getByRole('listbox', { name: 'Port map nodes' }).waitFor({ timeout: 10000 })
  const density = page.getByLabel('Density')
  for (const tier of ['compact', 'comfortable']) {
    await density.selectOption(tier)
    await page.waitForTimeout(60)
    await shot(`map-${tier}`)
  }
  await density.selectOption('default')
  await page.getByLabel('Kind').selectOption({ index: 1 })
  await page.getByRole('list', { name: 'Active filters' }).waitFor({ timeout: 10000 })
  await page.waitForTimeout(60)
  await shot('map-filtered')
  await page.getByRole('button', { name: /^Remove filter Kind:/ }).click()
  await page
    .getByRole('list', { name: 'Active filters' })
    .waitFor({ state: 'detached', timeout: 10000 })
  await page.getByLabel('Search nodes').fill('zzz-no-such-node')
  await page
    .getByRole('heading', { name: 'No nodes match these filters' })
    .waitFor({ timeout: 10000 })
  await page.waitForTimeout(60)
  await shot('map-no-results')
  await page.getByRole('button', { name: 'Clear filters' }).click()
  await page.getByRole('listbox', { name: 'Port map nodes' }).waitFor({ timeout: 10000 })
}

/** The peek, the key help and the palette, driven from the keyboard. */
async function captureOverlays(page, rail, shot) {
  await rail.getByRole('button', { name: /^Port map/ }).click()
  await page.getByRole('listbox', { name: 'Port map nodes' }).waitFor({ timeout: 10000 })
  await page.keyboard.press('j')
  await page.keyboard.press('Space')
  await page.getByRole('complementary', { name: 'Details' }).waitFor({ timeout: 10000 })
  // The panel first shows a skeleton; wait for the node facts it loads.
  await page.getByRole('button', { name: 'Open page' }).waitFor({ timeout: 20000 })
  await shot('port-map-peek')
  await page.keyboard.press('Space')

  await page.keyboard.press('?')
  await page.getByRole('dialog', { name: 'Keyboard' }).waitFor()
  await shot('help')
  await page.keyboard.press('Escape')

  await page.keyboard.press('Control+k')
  await page.getByRole('dialog', { name: 'Go to a destination' }).waitFor()
  await shot('palette')
  await page.keyboard.press('Escape')
}

/**
 * The proof detail full-screen route (ticket #96), opened from a Board
 * card: the render check learns to open it in addition to the nine
 * destinations. The fixture seeds an item for this; on a live workspace
 * with no board cards there is nothing to open, so the capture skips.
 */
async function captureProofDetail(page, rail, shot) {
  await rail.getByRole('button', { name: /^Board/ }).click()
  await page.getByRole('heading', { level: 1, name: 'Board' }).waitFor({ timeout: 10000 })
  const open = page.getByRole('button', { name: /Open proof detail for/ }).first()
  try {
    // The board reloads on navigation, so a card button may not exist yet
    // on the first paint; wait for one rather than racing the load.
    await open.waitFor({ state: 'visible', timeout: 10000 })
  } catch {
    console.log('proof detail: no board card to open, skipping this size')
    return
  }
  await open.scrollIntoViewIfNeeded()
  await open.click()
  await page
    .getByRole('heading', { level: 1, name: /Proof record for/ })
    .waitFor({ timeout: 10000 })
  await page.getByRole('heading', { name: 'Behaviour checks' }).waitFor({ timeout: 10000 })
  await page.getByRole('heading', { name: 'Gate actions' }).waitFor({ timeout: 10000 })
  await page.getByRole('heading', { level: 1, name: /Proof record for/ }).scrollIntoViewIfNeeded()
  await page.mouse.move(0, 0)
  await page.waitForTimeout(60)
  await shot('proof-detail')
  await page.getByRole('button', { name: 'Back to board' }).click()
  await page.getByRole('heading', { level: 1, name: 'Board' }).waitFor({ timeout: 10000 })
}

/** Below 1000px the rail is icons only: hover one to see its name. */
async function captureNarrowRail(page, rail, shot) {
  await rail.getByRole('button', { name: /^Overview/ }).hover()
  await page.waitForTimeout(60)
  await shot('rail-hover')
  await page.mouse.move(0, 0)
}

/** Every shot for one viewport size. */
async function captureSize(page, rail, size) {
  const dir = join(renderDir, `${size.width}x${size.height}`)
  mkdirSync(dir, { recursive: true })
  const shot = async (name) => {
    await page.screenshot({ path: join(dir, `${name}.png`) })
  }
  await page.setViewportSize(size)
  await captureDestinations(page, rail, shot)
  await captureProofDetail(page, rail, shot)
  await capturePortMapStates(page, rail, shot)
  await captureOverlays(page, rail, shot)
  if (size.width < 1000) await captureNarrowRail(page, rail, shot)
}

/** Break the substrate stub, rebuild, and capture the banner's error state. */
async function captureBannerError(page, breakStub) {
  writeFileSync(breakStub, 'process.exit(1)\n')
  const rebuild = page.getByRole('button', { name: 'Rebuild graph' })
  if ((await rebuild.count()) > 0) await rebuild.click()
  await page.getByText('The build failed').waitFor({ timeout: 30000 })
  await page.screenshot({ path: join(renderDir, '900x600', 'banner-error.png') })
}

/** Serve one workspace and walk the console at every size. */
async function renderWorkspace(workspace, env, options) {
  const running = await startServer({
    workspace,
    version: packageVersion(),
    env,
    status: () => statusReport(workspace, { env }),
    runBuild: (onProgress) => buildGraph({ workspace, env, onProgress }),
  })
  const browser = await chromium.launch()
  const problems = []
  try {
    console.log(`console  ${running.url}`)
    // One page for every size: the handshake token is single use, so the
    // console is opened once and resized, exactly as a person would.
    const context = await browser.newContext({ viewport: SIZES[0] })
    const page = await context.newPage()
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
    page.on('console', (message) => {
      if (message.type() === 'error') problems.push(`console error: ${message.text()}`)
    })
    page.on('requestfailed', (request) => {
      problems.push(
        `request failed: ${request.url()} (${request.failure()?.errorText ?? 'unknown'})`,
      )
    })

    await page.goto(running.url)
    const rail = page.getByRole('navigation', { name: 'Port Atlas' })
    await rail.waitFor({ timeout: 20000 })
    if ((await page.locator('#root > *').count()) === 0)
      problems.push('missing root: #root is empty')

    for (const size of SIZES) {
      await captureSize(page, rail, size)
    }

    await page.setViewportSize(SIZES[0])
    if (options.breakStub !== undefined) await captureBannerError(page, options.breakStub)
    if (options.seedJob !== undefined) {
      options.seedJob()
      await page.reload()
      await rail.waitFor({ timeout: 20000 })
      await page.getByRole('button', { name: /Build graph:/ }).waitFor({ timeout: 20000 })
      await page.waitForTimeout(60)
      await page.screenshot({ path: join(renderDir, '900x600', 'job-tray.png') })
    }
    await context.close()
  } finally {
    await browser.close()
    await running.close()
  }
  return problems
}

async function main() {
  rmSync(renderDir, { recursive: true, force: true })
  mkdirSync(renderDir, { recursive: true })
  buildConsole()
  if (!existsSync(join(defaultConsoleDir(), 'index.html'))) {
    throw new Error('The console build wrote no index.html')
  }

  const given = argValue('--workspace')
  let fixture
  try {
    let workspace
    let env = process.env
    let breakStub
    let seedJob
    if (given === undefined) {
      fixture = await prepareFixture()
      workspace = fixture.workspace
      env = fixture.env
      breakStub = join(fixture.seam.stubDir, 'stub.js')
      seedJob = () => seedRunningJob(workspace)
    } else {
      workspace = loadWorkspace(given)
    }
    const problems = await renderWorkspace(workspace, env, { breakStub, seedJob })
    if (problems.length > 0) {
      for (const problem of problems) console.error(problem)
      process.exitCode = 1
    } else {
      console.log(`Screenshots in ${renderDir}`)
    }
  } finally {
    fixture?.seam.cleanup()
  }
}

await main()
