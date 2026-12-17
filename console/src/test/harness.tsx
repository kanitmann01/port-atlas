import { delimiter, join } from 'node:path'
import { type RenderResult, render } from '@testing-library/react'
import type { JobBuildHandler, JobSyncHandler } from '../../../src/core/jobs/runner.ts'
import { JobStore } from '../../../src/core/jobs/store.ts'
import {
  DB_FILE,
  initWorkspace,
  loadWorkspace,
  type Workspace,
} from '../../../src/core/workspace/config.ts'
import { buildGraph } from '../../../src/extract/build.ts'
import { statusReport } from '../../../src/extract/status.ts'
import { createServerApp, type ServerApp } from '../../../src/server/app.ts'
import { createSeam, git, type Seam } from '../../../src/testing/workspace-fixture.ts'
import { App, type AppProps } from '../App.tsx'
import { type ApiClient, createApiClient } from '../api/client.ts'

export const HARNESS_PORT = 4320
export const HARNESS_ORIGIN = `http://127.0.0.1:${HARNESS_PORT}`

/** jsdom has no ResizeObserver or scrollIntoView; cmdk and the virtual list need them. */
export function installDomStubs(): void {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    class ResizeObserverStub {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver
  }
  if (typeof Element.prototype.scrollIntoView !== 'function') {
    Element.prototype.scrollIntoView = function scrollIntoView(): void {}
  }
  if (typeof Element.prototype.scrollTo !== 'function') {
    Element.prototype.scrollTo = function scrollTo(): void {}
  }
}

export interface ConsoleFixture {
  seam: Seam
  workspace: Workspace
  server: ServerApp
  api: ApiClient
  /** Owner credential shown once by workspace initialization, for identity seam tests. */
  ownerCredential?: string | undefined
  /** Make every later request fail like a dropped connection. */
  setOffline(offline: boolean): void
  cleanup(): void
}

export interface BootOptions {
  /** Run a real build before handing the console over. */
  build?: boolean
  /** Commit after the build, so the graph is stale. */
  stale?: boolean
  /** Wait this long before every request is answered, to see loading states. */
  latencyMs?: number
  /** Runs after the build and before the console renders. */
  afterBuild?: (workspace: Workspace) => void
  /** Put the stub gh on the seam PATH, so a sync reads recorded pages (ticket #15). */
  withGhStub?: boolean
  /** Extra environment over the seam's, for the stub gh fixtures. */
  env?: Record<string, string | undefined>
  /** Files the throwaway source repository holds instead of the default fixture. */
  sourceFiles?: Record<string, string>
  /** Put this runner stub folder first on the server's PATH, for swarm retry tests. */
  runnerStubDir?: string
  /** Override the server build handler, for controlled running build tests. */
  runBuild?: JobBuildHandler | undefined
  /** Override the server sync handler, for controlled running sync tests. */
  runSync?: JobSyncHandler | undefined
}

/**
 * Boot the console the way atlas serve does, in process: a temporary workspace
 * with two throwaway repositories, the real app builder, and a fetch that
 * threads the session cookie. No API response is ever hand-written.
 */
export async function bootConsole(options: BootOptions = {}): Promise<ConsoleFixture> {
  installDomStubs()
  const seam = createSeam({
    withGhStub: options.withGhStub === true,
    ...(options.sourceFiles === undefined ? {} : { sourceFiles: options.sourceFiles }),
  })
  const env: NodeJS.ProcessEnv = {
    ...seam.env,
    ...(options.runnerStubDir === undefined
      ? {}
      : { PATH: `${options.runnerStubDir}${delimiter}${seam.env.PATH ?? ''}` }),
    ...(options.env ?? {}),
  }
  const initialized = await initWorkspace({
    root: seam.workspace,
    source: seam.source,
    target: seam.target,
    owner: 'kanitmann01',
  })
  const workspace = loadWorkspace(seam.workspace)
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: HARNESS_PORT,
    env,
    // The console is served from its dist folder in atlas serve; these tests
    // never request static files, and jsdom has no file URL to resolve the
    // package root from, so the folder is named here.
    consoleDir: join(seam.root, 'console'),
    status: () => statusReport(workspace, { env }),
    runBuild: options.runBuild ?? ((onProgress) => buildGraph({ workspace, env, onProgress })),
    ...(options.runSync === undefined ? {} : { runSync: options.runSync }),
  })
  const exchange = await server.app.request(`${HARNESS_ORIGIN}/api/session`, {
    method: 'POST',
    headers: { origin: HARNESS_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ token: server.session.token }),
  })
  const cookie = (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  if (options.build === true) {
    const job = server.jobs.startBuild('command')
    const finished = await server.jobs.waitFor(job.id)
    if (finished.state !== 'succeeded') {
      throw new Error(`the fixture build failed: ${finished.error?.message ?? finished.state}`)
    }
  }
  options.afterBuild?.(workspace)
  if (options.stale === true) {
    git(seam.source, 'commit', '--allow-empty', '-q', '-m', 'move the source')
  }
  let offline = false
  const latency = options.latencyMs ?? 0
  const fetchThroughServer: typeof fetch = async (input, init) => {
    if (latency > 0) await new Promise((resolveWait) => setTimeout(resolveWait, latency))
    if (offline) throw new TypeError('Failed to fetch')
    const headers = new Headers(init?.headers)
    headers.set('origin', HARNESS_ORIGIN)
    headers.set('cookie', cookie)
    const request = new Request(new URL(String(input), HARNESS_ORIGIN), { ...init, headers })
    return server.app.request(request)
  }
  const api = createApiClient(fetchThroughServer)
  return {
    seam,
    workspace,
    server,
    api,
    ...(initialized.ownerCredential === undefined
      ? {}
      : { ownerCredential: initialized.ownerCredential }),
    setOffline: (value) => {
      offline = value
    },
    cleanup: () => {
      server.close()
      seam.cleanup()
    },
  }
}

/**
 * Render the shell against the in-process server, with fast job polling.
 * The jsdom address bar persists across tests in a file, and the shell
 * now writes its view there (ticket 21), so each render starts from a
 * clean URL unless `initialSearch` names the link being opened.
 */
export function renderConsole(
  fixture: ConsoleFixture,
  props: Partial<AppProps> = {},
  initialSearch = '',
): RenderResult {
  window.history.replaceState(null, '', `/${initialSearch}`)
  return render(<App api={fixture.api} jobPollMs={25} {...props} />)
}

/** Insert a running job that began at `startedAt`, as a reload would find it. */
export function seedRunningJob(workspace: Workspace, startedAt: Date): string {
  const store = new JobStore(join(workspace.cacheDir, DB_FILE))
  try {
    const job = store.create({ name: 'Build graph', type: 'build', startedBy: 'command' })
    store.update(job.id, {
      state: 'running',
      startedAt: startedAt.toISOString(),
      phase: 'Extracting agent-desk',
      done: 3,
      total: 6,
    })
    return job.id
  } finally {
    store.close()
  }
}
