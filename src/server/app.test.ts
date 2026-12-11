import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []

function testWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-server-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  return workspaceFrom(root, {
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
}

function boot(options: { port?: number } = {}): ServerApp {
  const workspace = testWorkspace()
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: options.port ?? 4310,
    status: async () => ({
      workspace: workspace.root,
      build: null,
      stale: true,
      nodes: 0,
      repositories: [],
    }),
  })
  servers.push(server)
  return server
}

const ORIGIN = 'http://127.0.0.1:4310'

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('the session handshake', () => {
  it('exchanges the one-time token for an HttpOnly SameSite=Strict cookie', async () => {
    const server = boot()
    const response = await server.app.request(`${ORIGIN}/api/session`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ token: server.session.token }),
    })
    expect(response.status).toBe(200)
    const cookie = response.headers.get('set-cookie') ?? ''
    expect(cookie).toMatch(/atlas_session=[^;]+/)
    expect(cookie).toMatch(/HttpOnly/i)
    expect(cookie).toMatch(/SameSite=Strict/i)
    expect(cookie).toMatch(/Path=\//)
    expect(cookie).not.toMatch(/Secure/i)
  })

  it('rejects the token once it has been exchanged', async () => {
    const server = boot()
    const token = server.session.token
    const exchange = () =>
      server.app.request(`${ORIGIN}/api/session`, {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      })
    expect((await exchange()).status).toBe(200)
    const reused = await exchange()
    expect(reused.status).toBe(401)
    const body = (await reused.json()) as { error: { code: string } }
    expect(body.error.code).toBe('CONSOLE_TOKEN_INVALID')
    expect(reused.headers.get('set-cookie')).toBeNull()
  })

  it('rejects a foreign Origin at the exchange and issues no cookie', async () => {
    const server = boot()
    const response = await server.app.request(`${ORIGIN}/api/session`, {
      method: 'POST',
      headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ token: server.session.token }),
    })
    expect(response.status).toBe(403)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('CONSOLE_ORIGIN_REJECTED')
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  it('rejects a foreign Origin on an API call that carries the session cookie', async () => {
    const server = boot()
    const exchange = await server.app.request(`${ORIGIN}/api/session`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ token: server.session.token }),
    })
    const cookie = (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const response = await server.app.request(`${ORIGIN}/api/status`, {
      headers: { origin: 'http://evil.example', cookie },
    })
    expect(response.status).toBe(403)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('CONSOLE_ORIGIN_REJECTED')
  })

  it('rejects a state-changing request with no Origin', async () => {
    const server = boot()
    const response = await server.app.request(`${ORIGIN}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: server.session.token }),
    })
    expect(response.status).toBe(403)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('CONSOLE_ORIGIN_REQUIRED')
  })

  it('rejects a foreign Host', async () => {
    const server = boot()
    const response = await server.app.request('http://evil.example:4310/api/health')
    expect(response.status).toBe(403)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('CONSOLE_HOST_REJECTED')
  })

  it('never sends a CORS header, on answers, rejections or a preflight', async () => {
    const server = boot()
    const responses = [
      await server.app.request(`${ORIGIN}/api/health`),
      await server.app.request(`${ORIGIN}/api/session`, {
        method: 'POST',
        headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
        body: '{}',
      }),
      await server.app.request(`${ORIGIN}/api/status`, {
        method: 'OPTIONS',
        headers: { origin: ORIGIN, 'access-control-request-method': 'POST' },
      }),
    ]
    for (const response of responses) {
      for (const [name] of response.headers) {
        expect(name.toLowerCase()).not.toMatch(/^access-control-/)
      }
    }
  })

  it('carries the security headers on every answer', async () => {
    const server = boot()
    for (const response of [
      await server.app.request(`${ORIGIN}/api/health`),
      await server.app.request('http://evil.example:4310/api/health'),
      await server.app.request(`${ORIGIN}/api/status`),
    ]) {
      expect(response.headers.get('content-security-policy')).toBe("default-src 'self'")
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    }
  })

  it('answers health without a cookie: liveness, version and no build yet', async () => {
    const server = boot()
    const response = await server.app.request(`${ORIGIN}/api/health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok', version: '0.1.0', build: null })
  })

  it('answers another resource 401 with a code without the session cookie', async () => {
    const server = boot()
    const response = await server.app.request(`${ORIGIN}/api/status`)
    expect(response.status).toBe(401)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('CONSOLE_UNAUTHENTICATED')
  })

  it('answers a resource that throws with the JSON error anatomy, not a plain 500', async () => {
    const workspace = testWorkspace()
    const server = createServerApp({
      workspace,
      version: '0.1.0',
      port: 4310,
      status: async () => {
        throw new Error('the graph database is locked')
      },
    })
    servers.push(server)
    const exchange = await server.app.request(`${ORIGIN}/api/session`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ token: server.session.token }),
    })
    const cookie = (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const response = await server.app.request(`${ORIGIN}/api/status`, {
      headers: { origin: ORIGIN, cookie },
    })
    expect(response.status).toBe(500)
    expect(response.headers.get('content-type')).toMatch(/application\/json/)
    const body = (await response.json()) as {
      error: { code: string; message: string; why?: string; fix?: string; preserved?: string }
    }
    expect(body.error.code).toBe('CONSOLE_INTERNAL')
    expect(body.error.message).toBeTruthy()
    expect(body.error.why).toContain('the graph database is locked')
    expect(body.error.fix).toBeTruthy()
    expect(body.error.preserved).toBeTruthy()
    expect(response.headers.get('content-security-policy')).toBe("default-src 'self'")
  })

  it('rejects a wrong token without issuing a cookie', async () => {
    const server = boot()
    const response = await server.app.request(`${ORIGIN}/api/session`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'not-the-token' }),
    })
    expect(response.status).toBe(401)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('CONSOLE_TOKEN_INVALID')
    expect(response.headers.get('set-cookie')).toBeNull()
  })
})
