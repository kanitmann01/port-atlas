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
import { initWorkspace, loadWorkspace } from '../src/core/workspace/config.ts'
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
  return { seam, workspace, env: seam.env }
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
    let sizeLabel = `${SIZES[0].width}x${SIZES[0].height}`
    page.on('pageerror', (error) => problems.push(`${sizeLabel} page error: ${error.message}`))
    page.on('console', (message) => {
      if (message.type() === 'error') {
        problems.push(`${sizeLabel} console error: ${message.text()}`)
      }
    })
    page.on('requestfailed', (request) => {
      problems.push(
        `${sizeLabel} request failed: ${request.url()} (${request.failure()?.errorText ?? 'unknown'})`,
      )
    })

    await page.goto(running.url)
    const rail = page.getByRole('navigation', { name: 'Port Atlas' })
    await rail.waitFor({ timeout: 20000 })
    const rootChildren = await page.locator('#root > *').count()
    if (rootChildren === 0) problems.push(`${sizeLabel} missing root: #root is empty`)

    for (const size of SIZES) {
      sizeLabel = `${size.width}x${size.height}`
      await page.setViewportSize(size)
      const dir = join(renderDir, sizeLabel)
      mkdirSync(dir, { recursive: true })
      const shot = async (name) => {
        await page.screenshot({ path: join(dir, `${name}.png`) })
      }

      for (const destination of DESTINATIONS) {
        await rail.getByRole('button', { name: new RegExp(`^${destination.label}`) }).click()
        await page
          .getByRole('heading', { level: 1, name: destination.label })
          .waitFor({ timeout: 10000 })
        await page.mouse.move(0, 0)
        await page.waitForTimeout(60)
        await shot(destination.id)
      }

      // The Port map: a row, its peek, then the overlays.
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

    // The banner's error state: break the substrate stub, then rebuild.
    if (options.breakStub !== undefined) {
      writeFileSync(options.breakStub, 'process.exit(1)\n')
      const rebuild = page.getByRole('button', { name: 'Rebuild graph' })
      if ((await rebuild.count()) > 0) await rebuild.click()
      await page.getByText('The build failed').waitFor({ timeout: 30000 })
      await page.screenshot({ path: join(renderDir, `${sizeLabel}`, 'banner-error.png') })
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
    if (given === undefined) {
      fixture = await prepareFixture()
      workspace = fixture.workspace
      env = fixture.env
      breakStub = join(fixture.seam.stubDir, 'stub.js')
    } else {
      workspace = loadWorkspace(given)
    }
    const problems = await renderWorkspace(workspace, env, { breakStub })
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
