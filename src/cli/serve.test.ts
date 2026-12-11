import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CLI_PATH, createSeam, runInProcess, type Seam } from './seam.test-utils.ts'

const consoleDist = resolve('console/dist')
let createdConsole = false

/** A built console must exist for serve; make a stand-in when none was built. */
function ensureConsole(): void {
  if (existsSync(join(consoleDist, 'index.html'))) return
  mkdirSync(consoleDist, { recursive: true })
  writeFileSync(join(consoleDist, 'index.html'), '<!doctype html><div id="root"></div>')
  createdConsole = true
}

interface ServeProcess {
  child: ChildProcess
  url: string
  port: number
  token: string
  origin: string
}

const running: ServeProcess[] = []
const seams: Seam[] = []

async function prepareWorkspace(): Promise<Seam> {
  const seam = createSeam()
  seams.push(seam)
  const result = await runInProcess(seam, ['init', '--owner', 'kanitmann01'])
  if (result.code !== 0) throw new Error(`init failed: ${result.stdout}${result.stderr}`)
  return seam
}

/** Spawn the real `atlas serve` and wait for the handshake URL on stdout. */
function startServe(seam: Seam): Promise<ServeProcess> {
  ensureConsole()
  const child = spawn(process.execPath, [CLI_PATH, 'serve'], {
    cwd: seam.workspace,
    env: seam.env,
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8')
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  return new Promise((resolveUrl, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`serve printed no URL. stdout: ${stdout} stderr: ${stderr}`)),
      30000,
    )
    const poll = setInterval(() => {
      const match = /http:\/\/127\.0\.0\.1:(\d+)\/#token=([A-Za-z0-9_-]+)/.exec(stdout)
      if (!match?.[1] || !match[2]) return
      clearInterval(poll)
      clearTimeout(timer)
      const started = {
        child,
        url: match[0],
        port: Number(match[1]),
        token: match[2],
        origin: `http://127.0.0.1:${match[1]}`,
      }
      running.push(started)
      resolveUrl(started)
    }, 25)
    child.on('exit', (code) => {
      clearInterval(poll)
      clearTimeout(timer)
      reject(new Error(`serve exited with ${code}. stdout: ${stdout} stderr: ${stderr}`))
    })
  })
}

interface RawResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

function request(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<RawResponse> {
  return new Promise((resolveResponse, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          body += chunk
        })
        res.on('end', () =>
          resolveResponse({ status: res.statusCode ?? 0, headers: res.headers, body }),
        )
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

function exchange(
  server: ServeProcess,
  headers: Record<string, string> = {},
): Promise<RawResponse> {
  return request(server.port, '/api/session', {
    method: 'POST',
    headers: {
      origin: server.origin,
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({ token: server.token }),
  })
}

function noCorsHeaders(headers: RawResponse['headers']): void {
  for (const name of Object.keys(headers)) {
    expect(name.toLowerCase()).not.toMatch(/^access-control-/)
  }
}

/** A raw request: curl sends the path exactly as written, dot segments and all. */
function curl(port: number, path: string): { status: number; body: string } {
  const result = spawnSync(
    'curl',
    ['--path-as-is', '-s', '-w', '\n%{http_code}', `http://127.0.0.1:${port}${path}`],
    { encoding: 'utf8' },
  )
  const out = result.stdout
  const split = out.lastIndexOf('\n')
  return { status: Number(out.slice(split + 1)), body: out.slice(0, split) }
}

afterEach(async () => {
  for (const server of running.splice(0)) {
    if (server.child.exitCode !== null) continue
    const exited = new Promise<void>((resolveExit) =>
      server.child.once('exit', () => resolveExit()),
    )
    server.child.kill()
    await Promise.race([exited, new Promise((resolveWait) => setTimeout(resolveWait, 5000))])
  }
  for (const seam of seams.splice(0)) seam.cleanup()
  if (createdConsole) {
    rmSync(consoleDist, { recursive: true, force: true })
    createdConsole = false
  }
})

describe('atlas serve as a process', () => {
  it('prints a handshake URL and answers health with liveness and the version', async () => {
    const seam = await prepareWorkspace()
    const server = await startServe(seam)
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=/)
    const health = await request(server.port, '/api/health')
    expect(health.status).toBe(200)
    const version = (
      JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string }
    ).version
    expect(JSON.parse(health.body)).toEqual({ status: 'ok', version, build: null })
  })

  it('exchanges the token for the cookie and rejects a reused token', async () => {
    const seam = await prepareWorkspace()
    const server = await startServe(seam)
    const first = await exchange(server)
    expect(first.status).toBe(200)
    const cookie = first.headers['set-cookie']
    const cookieText = Array.isArray(cookie) ? cookie.join(';') : (cookie ?? '')
    expect(cookieText).toMatch(/atlas_session=[^;]+/)
    expect(cookieText).toMatch(/HttpOnly/i)
    expect(cookieText).toMatch(/SameSite=Strict/i)
    expect(cookieText).not.toMatch(/Secure/i)
    const reused = await exchange(server)
    expect(reused.status).toBe(401)
    expect((JSON.parse(reused.body) as { error: { code: string } }).error.code).toBe(
      'CONSOLE_TOKEN_INVALID',
    )
  })

  it('rejects a foreign Origin at the token exchange', async () => {
    const seam = await prepareWorkspace()
    const server = await startServe(seam)
    const response = await exchange(server, { origin: 'http://evil.example' })
    expect(response.status).toBe(403)
    expect((JSON.parse(response.body) as { error: { code: string } }).error.code).toBe(
      'CONSOLE_ORIGIN_REJECTED',
    )
    expect(response.headers['set-cookie']).toBeUndefined()
  })

  it('rejects a foreign Host', async () => {
    const seam = await prepareWorkspace()
    const server = await startServe(seam)
    const response = await request(server.port, '/api/health', {
      headers: { host: 'evil.example' },
    })
    expect(response.status).toBe(403)
    expect((JSON.parse(response.body) as { error: { code: string } }).error.code).toBe(
      'CONSOLE_HOST_REJECTED',
    )
  })

  it('sends no CORS header on answers, rejections or a preflight', async () => {
    const seam = await prepareWorkspace()
    const server = await startServe(seam)
    const responses = [
      await request(server.port, '/api/health'),
      await exchange(server, { origin: 'http://evil.example' }),
      await request(server.port, '/api/status', {
        method: 'OPTIONS',
        headers: {
          origin: server.origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      }),
    ]
    for (const response of responses) noCorsHeaders(response.headers)
  })

  it('carries the security headers on every response', async () => {
    const seam = await prepareWorkspace()
    const server = await startServe(seam)
    for (const response of [
      await request(server.port, '/api/health'),
      await request(server.port, '/api/health', { headers: { host: 'evil.example' } }),
      await request(server.port, '/'),
    ]) {
      expect(response.headers['content-security-policy']).toBe("default-src 'self'")
      expect(response.headers['x-content-type-options']).toBe('nosniff')
      expect(response.headers['referrer-policy']).toBe('no-referrer')
    }
  })

  it('refuses a raw path that escapes the console folder', async () => {
    const seam = await prepareWorkspace()
    const server = await startServe(seam)
    // %2f survives URL normalisation, so the dot segments reach the static
    // lookup, which decodes them: only the lookup's own guard stops them.
    const response = curl(server.port, '/..%2f..%2fpackage.json')
    expect(response.status).toBe(404)
    expect(response.body).not.toContain('"name": "port-atlas"')
    expect((JSON.parse(response.body) as { error: { code: string } }).error.code).toBe(
      'CONSOLE_NOT_FOUND',
    )
  })

  it('exits with a coded error when the port is already in use', async () => {
    const seam = await prepareWorkspace()
    const server = await startServe(seam)
    const child = spawn(process.execPath, [CLI_PATH, 'serve', '--port', String(server.port)], {
      cwd: seam.workspace,
      env: seam.env,
    })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    const code = await new Promise<number | null>((resolveCode) => child.on('exit', resolveCode))
    expect(code).toBe(1)
    expect(stderr).toContain('CONSOLE_PORT_IN_USE')
    expect(stderr).toContain(`Port ${server.port} is already in use`)
    expect(stderr).toMatch(/why:/)
    expect(stderr).toMatch(/fix:/)
    expect(stderr).toMatch(/preserved:/)
    expect(stderr).not.toMatch(/EADDRINUSE|UnhandledPromiseRejection|node:net/)
  })

  it('exits with a coded error when there is no workspace', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'port-atlas-serve-empty-'))
    try {
      const child = spawn(process.execPath, [CLI_PATH, 'serve'], { cwd: empty })
      let stderr = ''
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      const code = await new Promise<number | null>((resolveCode) => child.on('exit', resolveCode))
      expect(code).toBe(1)
      expect(stderr).toContain('ATLAS_WORKSPACE_NOT_INITIALISED')
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })

  it.skipIf(existsSync(join(consoleDist, 'index.html')))(
    'exits with a coded error when the console was never built',
    async () => {
      const seam = await prepareWorkspace()
      const child = spawn(process.execPath, [CLI_PATH, 'serve'], {
        cwd: seam.workspace,
        env: seam.env,
      })
      let stderr = ''
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      const code = await new Promise<number | null>((resolveCode) => child.on('exit', resolveCode))
      expect(code).toBe(1)
      expect(stderr).toContain('CONSOLE_ASSETS_MISSING')
      expect(stderr).toMatch(/pnpm build/)
    },
  )
})
