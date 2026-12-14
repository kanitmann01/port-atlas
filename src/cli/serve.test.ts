import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  CONSOLE_STAMP_FILE,
  consoleAssetHash,
  consoleSourceHash,
} from '../server/console-freshness.ts'
import { CLI_PATH, createSeam, runInProcess, type Seam } from './seam.test-utils.ts'

/**
 * Hand-write a fixture stamp from the read helpers alone, simulating the
 * stamp a genuine build leaves. The production writer exists only in
 * console/vite.config.ts (ticket #173 verifier follow-up), so tests must
 * never import one.
 */
function writeFixtureStamp(consoleDir: string, sha256: string): void {
  const assetSha256 = consoleAssetHash(consoleDir)
  if (assetSha256 === null) throw new Error('fixture dist holds no assets to stamp')
  const stamp = { version: 1, sha256, assetSha256 }
  writeFileSync(join(consoleDir, CONSOLE_STAMP_FILE), `${JSON.stringify(stamp, null, 2)}\n`)
}

/**
 * An isolated stand-in built console (ticket #173): a temp folder shaped
 * like a checkout (`console/` sources beside `console/dist` assets) with a
 * stamp binding both, handed to serve through PORT_ATLAS_CONSOLE_DIR. No
 * test in this file may stamp or write into the real `console/dist`:
 * stamping the real folder without rebuilding it once vouched for a stale
 * real bundle in the post-#169 walkthrough.
 */
const fixtureRoot = mkdtempSync(join(tmpdir(), 'port-atlas-serve-console-'))
const fixtureConsoleRoot = join(fixtureRoot, 'console')
const fixtureConsoleDist = join(fixtureConsoleRoot, 'dist')
mkdirSync(join(fixtureConsoleRoot, 'src'), { recursive: true })
mkdirSync(join(fixtureConsoleDist, 'assets'), { recursive: true })
writeFileSync(join(fixtureConsoleRoot, 'index.html'), '<!doctype html><div id="root"></div>')
writeFileSync(join(fixtureConsoleRoot, 'src', 'app.ts'), 'export const a = 1\n')
writeFileSync(join(fixtureConsoleDist, 'index.html'), '<!doctype html><div id="root"></div>')
writeFileSync(join(fixtureConsoleDist, 'assets', 'app.js'), 'console.log(1)\n')
writeFixtureStamp(fixtureConsoleDist, consoleSourceHash(fixtureConsoleRoot) as string)

/** The seam environment with serve pointed at the isolated stand-in bundle. */
function serveEnv(seam: Seam): NodeJS.ProcessEnv {
  return { ...seam.env, PORT_ATLAS_CONSOLE_DIR: fixtureConsoleDist }
}

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true })
})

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
  const result = await runInProcess(seam, [
    'init',
    '--source',
    seam.source,
    '--target',
    seam.target,
    '--owner',
    'kanitmann01',
  ])
  if (result.code !== 0) throw new Error(`init failed: ${result.stdout}${result.stderr}`)
  return seam
}

/** Spawn the real `atlas serve` and wait for the handshake URL on stdout. */
function startServe(seam: Seam): Promise<ServeProcess> {
  const child = spawn(process.execPath, [CLI_PATH, 'serve'], {
    cwd: seam.workspace,
    env: serveEnv(seam),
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
    // node:http writes the path into the request line as given, unnormalised.
    const response = await request(server.port, '/..%2f..%2fpackage.json')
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
      env: serveEnv(seam),
    })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    const code = await new Promise<number | null>((resolveCode) => child.on('exit', resolveCode))
    expect(code).toBe(1)
    expect(stderr).toContain('ATLAS_PORT_IN_USE')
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

  it('exits with a coded error when the console was never built', async () => {
    const seam = await prepareWorkspace()
    // An isolated empty bundle folder, so this never depends on (or
    // touches) the real console/dist (ticket #173).
    const emptyDist = mkdtempSync(join(tmpdir(), 'port-atlas-serve-unbuilt-'))
    try {
      const child = spawn(process.execPath, [CLI_PATH, 'serve'], {
        cwd: seam.workspace,
        env: { ...seam.env, PORT_ATLAS_CONSOLE_DIR: emptyDist },
      })
      let stderr = ''
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      const code = await new Promise<number | null>((resolveCode) => child.on('exit', resolveCode))
      expect(code).toBe(1)
      expect(stderr).toContain('CONSOLE_ASSETS_MISSING')
      expect(stderr).toMatch(/pnpm build/)
    } finally {
      rmSync(emptyDist, { recursive: true, force: true })
    }
  })

  it('refuses a stale built console coded, telling the user to rebuild (ticket #169)', {
    timeout: 60000,
  }, async () => {
    const seam = await prepareWorkspace()
    // A fixture bundle in its own folder (via the console-dir override), so
    // corrupting its stamp cannot poison the shared real dist other suites
    // serve in parallel.
    const root = mkdtempSync(join(tmpdir(), 'port-atlas-stale-console-'))
    const fixtureRoot = join(root, 'console')
    const fixtureDist = join(fixtureRoot, 'dist')
    mkdirSync(join(fixtureRoot, 'src'), { recursive: true })
    mkdirSync(fixtureDist, { recursive: true })
    writeFileSync(join(fixtureRoot, 'index.html'), '<!doctype html><div id="root"></div>')
    writeFileSync(join(fixtureRoot, 'src', 'app.ts'), 'export const a = 1\n')
    writeFileSync(join(fixtureDist, 'index.html'), '<!doctype html><div id="root"></div>')
    const env = { ...seam.env, PORT_ATLAS_CONSOLE_DIR: fixtureDist }
    const stampPath = join(fixtureDist, CONSOLE_STAMP_FILE)
    try {
      const runServe = async (): Promise<{ code: number | null; stderr: string }> => {
        const child = spawn(process.execPath, [CLI_PATH, 'serve'], {
          cwd: seam.workspace,
          env,
        })
        let stderr = ''
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8')
        })
        const code = await new Promise<number | null>((resolveCode) =>
          child.on('exit', resolveCode),
        )
        return { code, stderr }
      }
      // A stamp that does not match the current sources: the bundle predates them.
      writeFileSync(stampPath, `${JSON.stringify({ version: 1, sha256: '0'.repeat(64) })}\n`)
      const mismatched = await runServe()
      expect(mismatched.code).toBe(1)
      expect(mismatched.stderr).toContain('CONSOLE_ASSETS_STALE')
      expect(mismatched.stderr).toMatch(/pnpm build/)

      // No stamp at all beside present sources is unverifiable, so it refuses too.
      rmSync(stampPath, { force: true })
      const unstamped = await runServe()
      expect(unstamped.code).toBe(1)
      expect(unstamped.stderr).toContain('CONSOLE_ASSETS_STALE')

      // Tamper-evidence regression (ticket #173): the stamp below is
      // written over the good assets first, then the assets are changed,
      // and serve refuses because the assets no longer match the stamp.
      // The order is deliberate: stamping old assets would match by
      // construction, and is prevented by caller isolation (the only
      // writer in the tree is the Vite build hook in
      // console/vite.config.ts), not by the hash itself. The property is
      // accident-resistance, not adversarial resistance.
      const hash = consoleSourceHash(fixtureRoot)
      if (hash === null) throw new Error('fixture sources missing for the stamp')
      writeFixtureStamp(fixtureDist, hash)
      writeFileSync(join(fixtureDist, 'index.html'), '<div id="root">OLD ASSETS</div>')
      const oldAssets = await runServe()
      expect(oldAssets.code).toBe(1)
      expect(oldAssets.stderr).toContain('CONSOLE_ASSETS_STALE')
      expect(oldAssets.stderr).toMatch(/pnpm build/)

      // Restoring the exact assets the stamp was written over serves again
      // (the state a genuine rebuild leaves behind).
      writeFileSync(join(fixtureDist, 'index.html'), '<!doctype html><div id="root"></div>')
      const child = spawn(process.execPath, [CLI_PATH, 'serve'], {
        cwd: seam.workspace,
        env,
      })
      try {
        const url = await new Promise<string>((resolveUrl, reject) => {
          let stdout = ''
          const timer = setTimeout(() => reject(new Error(`serve no URL: ${stdout}`)), 30000)
          child.stdout?.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8')
            if (stdout.includes('http://127.0.0.1:')) {
              clearTimeout(timer)
              resolveUrl(stdout)
            }
          })
          child.on('exit', (code) => reject(new Error(`serve exited ${code}: ${stdout}`)))
        })
        expect(url).toMatch(/http:\/\/127\.0\.0\.1:\d+\/#token=/)
      } finally {
        if (child.exitCode === null) {
          child.kill()
          await new Promise((done) => child.once('exit', done))
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
