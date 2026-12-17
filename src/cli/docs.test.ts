import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { workspaceConfigSchema } from '../core/workspace/config.ts'
import {
  CONSOLE_STAMP_FILE,
  consoleAssetHash,
  consoleSourceHash,
} from '../server/console-freshness.ts'
import { CLI_PATH, createSeam, runAsProcess, type Seam } from './seam.test-utils.ts'
import { usageText } from './usage.ts'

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

const root = resolve('.')
const reference = readFileSync(join(root, 'docs', 'reference.md'), 'utf8')
const readme = readFileSync(join(root, 'README.md'), 'utf8')

/** The `--flag` tokens in a text, without the leading dashes. */
function flagsIn(text: string): Set<string> {
  return new Set([...text.matchAll(/--[a-z][a-z-]*/g)].map((match) => match[0].slice(2)))
}

/** The block under a `Heading:` line of the usage text, up to the blank line that ends it. */
function usageBlock(heading: string, usage: string): string {
  const start = usage.indexOf(`${heading}:`)
  if (start === -1) throw new Error(`usage text has no ${heading} block`)
  const rest = usage.slice(start + heading.length + 1)
  const end = rest.indexOf('\n\n')
  return end === -1 ? rest : rest.slice(0, end)
}

/** Every command the usage text lists, in order. */
function usageCommands(usage: string): string[] {
  return usageBlock('Commands', usage)
    .split('\n')
    .map((line) => /^ {2}([a-z][a-z-]*)(?:\s|$)/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined)
}

/** The flags the usage text allows per command, globals included. */
function usageFlagsByCommand(usage: string): Map<string, Set<string>> {
  const global = flagsIn(usageBlock('Global options', usage))
  const groups: Record<string, string> = {
    init: 'init options',
    build: 'build options',
    status: 'status options',
    item: 'item options',
    identity: 'identity options',
    discover: 'discover options',
    scope: 'scope options',
    acceptance: 'acceptance options',
    issues: 'issues options',
    sync: 'sync options',
    serve: 'serve options',
    run: 'run options',
    mcp: 'Global options',
    'publish-checklist': 'publish-checklist and pull-checklist options',
    'pull-checklist': 'publish-checklist and pull-checklist options',
  }
  const byCommand = new Map<string, Set<string>>()
  for (const [command, heading] of Object.entries(groups)) {
    byCommand.set(command, new Set([...flagsIn(usageBlock(heading, usage)), ...global]))
  }
  return byCommand
}

/** The documented command sections of the reference: heading name to section text. */
function referenceSections(text: string): Map<string, string> {
  const sections = new Map<string, string>()
  const headings = [...text.matchAll(/^## atlas ([a-z][a-z-]*)(?:\s|$)/gm)]
  headings.forEach((heading, index) => {
    const start = (heading.index ?? 0) + heading[0].length
    const next = headings[index + 1]?.index ?? text.indexOf('\n## ', start)
    sections.set(heading[1] ?? '', text.slice(start, next === -1 ? text.length : next))
  })
  return sections
}

describe('documentation drift guard', () => {
  it('documents exactly the commands the usage text lists', () => {
    const documented = [...referenceSections(reference).keys()].sort()
    expect(documented).toEqual([...usageCommands(usageText())].sort())
  })

  it('documents exactly the flags the usage text allows, per command', () => {
    const allowed = usageFlagsByCommand(usageText())
    for (const [command, section] of referenceSections(reference)) {
      const expected = allowed.get(command)
      if (expected === undefined) throw new Error(`no usage flags known for ${command}`)
      // Global options are covered once, in the preamble both texts share.
      const documented = flagsIn(section)
      for (const global of ['json', 'help']) documented.delete(global)
      const expectedOwn = new Set(
        [...expected].filter((flag) => flag !== 'json' && flag !== 'help'),
      )
      expect(documented, `flags documented for atlas ${command}`).toEqual(expectedOwn)
    }
  })

  it('names only real commands in the README quick start', () => {
    const known = new Set([...usageCommands(usageText()), '--help'])
    const blocks = [...readme.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1] ?? '')
    const invoked = blocks.flatMap((block) =>
      [...block.matchAll(/\batlas ([a-z][a-z-]*|--help)\b/g)].map((match) => match[1] ?? ''),
    )
    expect(invoked.length).toBeGreaterThan(0)
    for (const command of invoked) expect(known.has(command), `atlas ${command}`).toBe(true)
    expect(readme).toContain('](docs/reference.md)')
  })

  it('names the port-capable runner set in the usage text (ticket #169)', () => {
    const usage = usageText()
    expect(usage).toContain(
      'porting runners: opencode, claude, codex; hermes and pi are refused for porting',
    )
    expect(usage).not.toContain('opencode, pi and hermes are refused')
    // The init --runner line carries the cannot-port consequence too (#175).
    expect(usage).toContain(
      'Preferred swarm runner (default hermes; hermes and pi refuse porting, opencode/claude/codex port)',
    )
  })

  it('describes --item as supported for mapping and criteria-draft, not refused (ticket #183, #203)', () => {
    const usage = usageText()
    // The run summary line shows mapping --item as an optional scope.
    expect(usage).toContain('mapping [--item <id>]')
    expect(usage).toContain('criteria-draft [--item <id>]')
    // The --item option line, and the --only line beside it.
    expect(usage).toContain('Port item an advisor, mapping or criteria-draft run is scoped to')
    expect(usage).toContain('optional for mapping and criteria-draft')
    expect(usage).toContain('refused for ontology and mining')
    expect(usage).toContain(
      'refused for advisor and for mapping or criteria-draft with --item, where --item selects its one slice',
    )
    expect(usage).not.toContain('refused on the other tasks')
  })

  it('shows an authoritativeImplementation contract example in README and reference that the workspace schema accepts', () => {
    for (const [name, text] of [
      ['README', readme],
      ['reference', reference],
    ] as const) {
      const examples = [...text.matchAll(/```json\n([\s\S]*?)```/g)]
        .map((match) => match[1] ?? '')
        .filter((block) => block.includes('"authoritativeImplementation"'))
      expect(examples, `${name} authoritativeImplementation example`).toHaveLength(1)
      const parsed = JSON.parse(examples[0] as string) as {
        porting?: {
          authoritativeImplementation?: {
            validationCommands?: Array<{ argv?: unknown }>
            tests?: { command?: unknown }
          }
        }
      }
      const result = workspaceConfigSchema.safeParse(parsed)
      expect(result.success, `${name} example: ${JSON.stringify(result.error?.issues)}`).toBe(true)
      expect(parsed.porting?.authoritativeImplementation?.tests?.command).toEqual([
        'node',
        '--test',
        '--test-reporter=tap',
      ])
      expect(
        parsed.porting?.authoritativeImplementation?.validationCommands?.[0]?.argv,
      ).toBeInstanceOf(Array)
    }
  })

  it('carries no em dashes in the README or the reference', () => {
    expect(readme).not.toContain('\u2014')
    expect(reference).not.toContain('\u2014')
  })
})

/**
 * An isolated stand-in built console (ticket #173): a temp folder shaped
 * like a checkout (`console/` sources beside `console/dist` assets) with a
 * stamp binding both, handed to serve through PORT_ATLAS_CONSOLE_DIR. This
 * test must never stamp or write into the real `console/dist`: stamping
 * the real folder without rebuilding it once vouched for a stale real
 * bundle in the post-#169 walkthrough.
 */
const fixtureRoot = mkdtempSync(join(tmpdir(), 'port-atlas-docs-console-'))
const fixtureConsoleRoot = join(fixtureRoot, 'console')
const fixtureConsoleDist = join(fixtureConsoleRoot, 'dist')
mkdirSync(join(fixtureConsoleRoot, 'src'), { recursive: true })
mkdirSync(join(fixtureConsoleDist, 'assets'), { recursive: true })
writeFileSync(join(fixtureConsoleRoot, 'index.html'), '<!doctype html><div id="root"></div>')
writeFileSync(join(fixtureConsoleRoot, 'src', 'app.ts'), 'export const a = 1\n')
writeFileSync(join(fixtureConsoleDist, 'index.html'), '<!doctype html><div id="root"></div>')
writeFileSync(join(fixtureConsoleDist, 'assets', 'app.js'), 'console.log(1)\n')
writeFixtureStamp(fixtureConsoleDist, consoleSourceHash(fixtureConsoleRoot) as string)

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true })
})

const seams: Seam[] = []

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

describe('quick start end to end against a throwaway workspace', { timeout: 120_000 }, () => {
  it('runs init, build, status and serve, then exchanges the one-time token once', async () => {
    const seam = createSeam()
    seams.push(seam)

    const init = runAsProcess(seam, [
      'init',
      '--source',
      seam.source,
      '--target',
      seam.target,
      '--owner',
      'acme',
    ])
    expect(init.code, init.stderr).toBe(0)
    expect(init.stdout).toContain('agent-desk')
    expect(init.stdout).toContain('nexuus-bot')

    const build = runAsProcess(seam, ['build'])
    expect(build.code, build.stderr).toBe(0)
    expect(build.stdout).toContain('pinned')

    const status = runAsProcess(seam, ['status'])
    expect(status.code, status.stderr).toBe(0)
    expect(status.stdout).toContain('fresh')
    expect(status.stdout).toContain('agent-desk')
    expect(status.stdout).toContain('nexuus-bot')

    const child = spawn(process.execPath, [CLI_PATH, 'serve'], {
      cwd: seam.workspace,
      env: { ...seam.env, PORT_ATLAS_CONSOLE_DIR: fixtureConsoleDist },
    })
    try {
      const { base, token } = await new Promise<{ base: string; token: string }>(
        (resolveUrl, reject) => {
          let stdout = ''
          const timer = setTimeout(
            () => reject(new Error(`serve printed no URL: ${stdout}`)),
            30000,
          )
          child.stdout?.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8')
            const match = /http:\/\/127\.0\.0\.1:(\d+)\/#token=([A-Za-z0-9_-]+)/.exec(stdout)
            if (match?.[1] && match[2]) {
              clearTimeout(timer)
              resolveUrl({ base: `http://127.0.0.1:${match[1]}`, token: match[2] })
            }
          })
          child.on('error', reject)
        },
      )

      const health = await fetch(`${base}/api/health`)
      expect(health.status).toBe(200)

      const exchange = (candidate: string): Promise<Response> =>
        fetch(`${base}/api/session`, {
          method: 'POST',
          headers: { origin: base, 'content-type': 'application/json' },
          body: JSON.stringify({ token: candidate }),
        })
      const first = await exchange(token)
      expect(first.status).toBe(200)
      expect(first.headers.get('set-cookie') ?? '').toContain('HttpOnly')
      await first.json()

      const second = await exchange(token)
      expect(second.status).not.toBe(200)
      await second.json()
    } finally {
      child.kill('SIGTERM')
      await new Promise((done) => child.once('exit', done))
    }
  })
})
