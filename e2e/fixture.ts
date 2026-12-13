import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { test as base, expect } from '@playwright/test'
import { GraphStore } from '../src/core/graph/store.ts'
import { CACHE_DIR, DB_FILE, initWorkspace, loadWorkspace } from '../src/core/workspace/config.ts'
import { buildGraph } from '../src/extract/build.ts'
import { statusReport } from '../src/extract/status.ts'
import { packageVersion } from '../src/server/paths.ts'
import { startServer } from '../src/server/serve.ts'
import type { Edge, Node } from '../src/shared/contracts.ts'
import { createRunnerStub } from '../src/swarm/stub.test-utils.ts'
import { createSeam, git, type Seam } from '../src/testing/workspace-fixture.ts'
import { githubIssuesPageSchema, mapGithubIssue } from '../src/tracker/gh.ts'
import { repositoryKey } from '../src/tracker/sync.ts'
import { TrackerStore } from '../src/tracker/tickets.ts'

export { git }

export const ITEM_ID = 'F-001'
export const AGENT_ID = 'stub-agent'
export const TICKET_NUMBER = 254
export const PROOF_EVIDENCE = 'inbox behaviour check output (stub port)'
export const EXCEPTION_DIFFERENCE = 'fetchInbox trims the saved title before rendering'

export interface Harness {
  seam: Seam
  workspace: ReturnType<typeof loadWorkspace>
  url: string
  problems: string[]
  sourceBefore: Map<string, string>
  targetBefore: Map<string, string>
}

/** Snapshot every file in a throwaway repository, keyed by relative path. */
export function snapshotTree(repo: string): Map<string, string> {
  const snapshot = new Map<string, string>()
  const walk = (dir: string, base: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path, base)
      else
        snapshot.set(
          path
            .slice(base.length + 1)
            .split('\\')
            .join('/'),
          readFileSync(path, 'utf8'),
        )
    }
  }
  walk(repo, repo)
  return snapshot
}

/**
 * Seed one Tier 0 capability chain into the built graph, the same fixture
 * enrichment the render check uses (seedPortMapCapability): capability to
 * screen to file, with the file's action triggered by the screen. Seeding
 * items from it in the browser is the real Tier 0 selection step.
 */
function seedPortMapCapability(workspace: ReturnType<typeof loadWorkspace>): void {
  const node = (partial: Node): Node => partial
  const nodes: Node[] = [
    node({
      id: 'agent-desk:Capability/inbox',
      repo: 'agent-desk',
      kind: 'Capability',
      label: 'inbox',
      props: { tier: 'tier0', section: 'inbox', counterpart: 'unknown' },
      provenance: 'parsed',
      extractor: 'fixture',
    }),
    node({
      id: 'agent-desk:Screen/inbox',
      repo: 'agent-desk',
      kind: 'Screen',
      label: 'Inbox',
      props: { href: '/inbox', label: 'Inbox' },
      provenance: 'parsed',
      extractor: 'fixture',
    }),
    node({
      id: 'agent-desk:File/src/render-inbox.ts',
      repo: 'agent-desk',
      kind: 'File',
      label: 'render-inbox.ts',
      file: 'src/render-inbox.ts',
      props: {},
      provenance: 'parsed',
      extractor: 'fixture',
    }),
    node({
      id: 'agent-desk:Action/_render_inbox_fetch',
      repo: 'agent-desk',
      kind: 'Action',
      label: '_render_inbox_fetch',
      file: 'src/render-inbox.ts',
      props: {},
      provenance: 'parsed',
      extractor: 'fixture',
    }),
  ]
  const edge = (partial: Edge): Edge => partial
  const edges: Edge[] = [
    edge({
      id: 'agent-desk:Capability/inbox|contains|agent-desk:Screen/inbox',
      source: 'agent-desk:Capability/inbox',
      target: 'agent-desk:Screen/inbox',
      relation: 'contains',
      props: { tier: 'tier0' },
      provenance: 'parsed',
      evidence: ['agent-desk:src/render-inbox.ts:1'],
    }),
    edge({
      id: 'agent-desk:Screen/inbox|contains|agent-desk:File/src/render-inbox.ts',
      source: 'agent-desk:Screen/inbox',
      target: 'agent-desk:File/src/render-inbox.ts',
      relation: 'contains',
      props: {},
      provenance: 'parsed',
      evidence: ['agent-desk:src/render-inbox.ts:1'],
    }),
    edge({
      id: 'agent-desk:Screen/inbox|triggers|agent-desk:Action/_render_inbox_fetch',
      source: 'agent-desk:Screen/inbox',
      target: 'agent-desk:Action/_render_inbox_fetch',
      relation: 'triggers',
      props: {},
      provenance: 'parsed',
      evidence: ['agent-desk:src/render-inbox.ts:1'],
    }),
  ]
  const store = new GraphStore(join(workspace.cacheDir, DB_FILE))
  try {
    const build = store.currentBuild()
    if (build === null) throw new Error('the fixture build did not become current')
    store.writeGraph(build.id, nodes, edges)
  } finally {
    store.close()
  }
}

/**
 * Seed the tracker store from the recorded gh page, as a sync through the
 * stub `gh` would leave it (the tickets server test pattern): ticket #254
 * only, so the Tickets screen shows one synced ticket for the dry run.
 */
function seedTicketStore(workspace: ReturnType<typeof loadWorkspace>): void {
  const raw = JSON.parse(
    readFileSync(new URL('../src/tracker/fixtures/issues-page1.json', import.meta.url), 'utf8'),
  ) as unknown
  const page = githubIssuesPageSchema.parse(raw)
  const records = page
    .map((item) => mapGithubIssue(item, '2026-12-11T08:00:00.000Z'))
    .filter((record) => record.number === TICKET_NUMBER)
  if (records.length !== 1) throw new Error('the recorded gh page lost ticket #254')
  mkdirSync(join(workspace.root, CACHE_DIR), { recursive: true })
  const store = new TrackerStore(join(workspace.cacheDir, DB_FILE))
  try {
    store.upsertTickets(repositoryKey(workspace), records)
    store.saveSyncState({
      repository: repositoryKey(workspace),
      watermark: '2026-12-10T23:24:41Z',
      lastSyncAt: '2026-12-11T08:00:00Z',
      etag: null,
    })
  } finally {
    store.close()
  }
}

/**
 * One throwaway fixture workspace per test: the render-check seam (stub
 * substrate and stub gh on the PATH, pinned throwaway repositories), a
 * stub swarm runner (hermes) first on the PATH for any job that would
 * dispatch, a real build, the capability and ticket seeds, and the real
 * server on an ephemeral port. The caller closes the returned server.
 */
async function prepareHarness(): Promise<Harness & { close(): Promise<void> }> {
  const seam = createSeam({ withGhStub: true })
  const runnerDir = join(seam.root, 'runner-stub')
  mkdirSync(runnerDir, { recursive: true })
  const runner = createRunnerStub({ names: ['hermes'], dir: runnerDir })
  const env: NodeJS.ProcessEnv = {
    ...seam.env,
    PATH: `${seam.stubDir}${delimiter}${runner.dir}${delimiter}${process.env.PATH ?? ''}`,
  }
  await initWorkspace({
    root: seam.workspace,
    source: seam.source,
    target: seam.target,
    owner: 'kanitmann01',
  })
  const workspace = loadWorkspace(seam.workspace)
  await buildGraph({ workspace, env })
  seedPortMapCapability(workspace)
  seedTicketStore(workspace)
  const running = await startServer({
    workspace,
    version: packageVersion(),
    env,
    status: () => statusReport(workspace, { env }),
    runBuild: (onProgress) => buildGraph({ workspace, env, onProgress }),
  })
  return {
    seam,
    workspace,
    url: running.url,
    problems: [],
    sourceBefore: snapshotTree(seam.source),
    targetBefore: snapshotTree(seam.target),
    close: async () => {
      await running.close()
      seam.cleanup()
    },
  }
}

interface HarnessFixtures {
  harness: Harness & { url: string }
}

export const test = base.extend<HarnessFixtures>({
  harness: async ({ page }, use) => {
    const prepared = await prepareHarness()
    const problems = prepared.problems
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
    page.on('console', (message) => {
      if (message.type() === 'error') problems.push(`console error: ${message.text()}`)
    })
    page.on('requestfailed', (request) => {
      problems.push(
        `request failed: ${request.url()} (${request.failure()?.errorText ?? 'unknown'})`,
      )
    })
    await page.goto(prepared.url)
    await page.getByRole('navigation', { name: 'Port Atlas' }).waitFor({ timeout: 20_000 })
    await use({ ...prepared, url: prepared.url })
    // The journey fails on a console error and on a failed network request,
    // not only on a missing element (ticket #28).
    expect(problems, `browser problems:\n${problems.join('\n')}`).toEqual([])
    await prepared.close()
  },
})

export { expect }
