import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import { createServerApp, type ServerApp } from './app.ts'

const PORT = 4313
const ORIGIN = `http://127.0.0.1:${PORT}`

let root: string
let workspace: Workspace
let consoleDir: string
let server: ServerApp

async function call(path: string): Promise<Response> {
  return server.app.request(`${ORIGIN}${path}`)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'port-atlas-static-'))
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  consoleDir = join(root, 'console')
  mkdirSync(join(consoleDir, 'assets'), { recursive: true })
  writeFileSync(join(consoleDir, 'index.html'), '<!doctype html><div id="root"></div>')
  writeFileSync(join(consoleDir, 'assets', 'app.js'), 'console.log("hi")')
  writeFileSync(join(consoleDir, 'styles.css'), 'body { margin: 0 }')
  writeFileSync(join(root, 'secret.txt'), 'do not serve me')
  workspace = workspaceFrom(root, {
    schemaVersion: 1,
    repositories: [
      {
        name: 'agent-desk',
        path: join(root, 'agent-desk'),
        role: 'source',
        github: { owner: 'kanitmann01', name: 'agent-desk' },
      },
      {
        name: 'nexuus-bot',
        path: join(root, 'nexuus-bot'),
        role: 'target',
        github: { owner: 'kanitmann01', name: 'nexuus-bot' },
      },
    ],
    adapters: { substrate: 'graphify' },
    runner: 'hermes',
  })
  server = createServerApp({
    workspace,
    version: '0.1.0',
    port: PORT,
    consoleDir,
    status: async () => ({ workspace: root, build: null, stale: true, nodes: 0, repositories: [] }),
  })
})

afterEach(() => {
  server.close()
  rmSync(root, { recursive: true, force: true })
})

describe('the console assets', () => {
  it('serves the index page at the root', async () => {
    const response = await call('/')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/text\/html/)
    expect(await response.text()).toContain('id="root"')
  })

  it('serves files with their MIME type', async () => {
    const script = await call('/assets/app.js')
    expect(script.status).toBe(200)
    expect(script.headers.get('content-type')).toMatch(/text\/javascript/)
    expect(await script.text()).toBe('console.log("hi")')
    const css = await call('/styles.css')
    expect(css.headers.get('content-type')).toMatch(/text\/css/)
  })

  it('falls back to the index page for a client-side path', async () => {
    const response = await call('/map/nexuus-bot')
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('id="root"')
  })

  it('never serves a file outside the console folder', async () => {
    for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/../../secret.txt']) {
      const response = await call(path)
      const body = await response.text()
      expect(body, path).not.toContain('do not serve me')
    }
  })

  it('keeps an unknown API path a JSON 404, not the index page', async () => {
    const exchange = await server.app.request(`${ORIGIN}/api/session`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ token: server.session.token }),
    })
    const cookie = (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const response = await server.app.request(`${ORIGIN}/api/nope`, {
      headers: { origin: ORIGIN, cookie },
    })
    expect(response.status).toBe(404)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('CONSOLE_NOT_FOUND')
  })

  it('answers a coded error when the console was never built', async () => {
    server.close()
    server = createServerApp({
      workspace,
      version: '0.1.0',
      port: PORT,
      consoleDir: join(root, 'missing-console'),
      status: async () => ({
        workspace: root,
        build: null,
        stale: true,
        nodes: 0,
        repositories: [],
      }),
    })
    const response = await call('/')
    expect(response.status).toBe(503)
    const body = (await response.json()) as { error: { code: string; fix: string } }
    expect(body.error.code).toBe('CONSOLE_ASSETS_MISSING')
    expect(body.error.fix).toMatch(/pnpm build/)
  })
})
