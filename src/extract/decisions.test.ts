import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Edge, Node } from '../shared/contracts.ts'
import { extractDecisions } from './decisions/index.ts'
import type { GitCapability } from './extractor.ts'
import { gitCapability } from './git.ts'

const PIN = 'a'.repeat(40)
const FIXTURES = join(import.meta.dirname, '..', '..', 'test', 'fixtures', 'decisions')
const tempDirs: string[] = []

function goldenExport(): string {
  return join(FIXTURES, 'golden', 'export')
}

function goldenSource(): string {
  return join(FIXTURES, 'golden', 'source')
}

function exportsOf(): Record<string, string> {
  return { 'agent-desk': goldenSource(), 'nexuus-bot': goldenExport() }
}

function gitOf(repos: Record<string, string>): Record<string, GitCapability> {
  return Object.fromEntries(Object.entries(repos).map(([name, dir]) => [name, gitCapability(dir)]))
}

function copyGoldenExport(): string {
  const dir = tempDir()
  cpSync(goldenExport(), dir, { recursive: true })
  return dir
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

/** Stage everything and commit it with a throwaway identity; returns the sha. */
function commitAll(cwd: string, message: string): string {
  git(cwd, 'add', '.')
  git(
    cwd,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    message,
  )
  return git(cwd, 'rev-parse', 'HEAD').trim()
}

/** A throwaway repository with one commit touching the given file. */
function commitRepo(file: string): { repoDir: string; sha: string } {
  const repoDir = tempDir()
  git(repoDir, 'init', '-q')
  mkdirSync(join(repoDir, ...file.split('/').slice(0, -1)), { recursive: true })
  writeFileSync(join(repoDir, ...file.split('/')), 'export {}\n')
  return { repoDir, sha: commitAll(repoDir, 'fixture commit') }
}

/** Replace the decisions log in an export with the given table rows. */
function writeDecisionsLog(exportDir: string, rows: readonly string[]): void {
  writeFileSync(
    join(exportDir, 'docs/engagement/decisions.md'),
    ['| # | Date | Decision | Why |', '|---|---|---|---|', ...rows, ''].join('\n'),
  )
}

const d1: Node = {
  id: 'shared:Decision/D1',
  repo: 'shared',
  kind: 'Decision',
  label: 'D1',
  file: 'docs/engagement/decisions.md',
  line: 5,
  props: {
    source: 'decisions_log',
    decisionId: 'D1',
    date: '2026-12-08',
    decision: 'Delivery is branch + PR per ticket `905b879`.',
    why: 'Parallel agents cannot share one working tree.',
    tickets: [],
    commits: ['905b879'],
    pinnedCommit: PIN,
  },
  provenance: 'parsed',
  extractor: 'decisions',
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-decisions-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('extractDecisions', () => {
  it('records an issue for each missing document instead of throwing', async () => {
    const result = await extractDecisions({ exportDir: tempDir(), commit: PIN })

    expect(result.issues).toEqual([
      { path: 'docs/engagement/decisions.md', message: 'Decisions log not found in the export' },
      {
        path: 'docs/engagement/face-port-exceptions.md',
        message: 'Exception table not found in the export',
      },
    ])
    expect(result.nodes).toEqual([])
    expect(result.edges).toEqual([])
  })

  it('turns a decisions log row into a Decision node with its citation', async () => {
    const result = await extractDecisions({ exportDir: goldenExport(), commit: PIN })

    expect(result.nodes).toContainEqual(d1)
  })

  it('links a decision to the document that records it', async () => {
    const result = await extractDecisions({ exportDir: goldenExport(), commit: PIN })

    expect(result.edges).toContainEqual({
      id: 'documented_in|shared:Decision/D1|nexuus-bot:Doc/docs/engagement/decisions.md',
      source: 'shared:Decision/D1',
      target: 'nexuus-bot:Doc/docs/engagement/decisions.md',
      relation: 'documented_in',
      props: { citation: 'docs/engagement/decisions.md:5' },
      provenance: 'parsed',
    })
  })

  it('records a malformed decisions row as an issue and keeps the other rows', async () => {
    const exportDir = copyGoldenExport()
    appendFileSync(
      join(exportDir, 'docs/engagement/decisions.md'),
      '| D3 | 2026-12-08 | only three cells |\n',
    )

    const result = await extractDecisions({ exportDir, commit: PIN })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/decisions.md',
      line: 9,
      message: 'Decision row has 3 cells; expected 4',
    })
    expect(result.nodes).toContainEqual(d1)
  })

  it('turns an exception-table row into a Decision node naming its source', async () => {
    const result = await extractDecisions({ exportDir: goldenExport(), commit: PIN })

    expect(result.nodes).toContainEqual({
      id: 'shared:Decision/EX-1',
      repo: 'shared',
      kind: 'Decision',
      label: 'EX-1',
      file: 'docs/engagement/face-port-exceptions.md',
      line: 5,
      props: {
        source: 'exception_table',
        row: 1,
        item: '`sheet.tsx` + `sheet.css`',
        where: '`frontend/src/face/sheet.*`',
        decision: 'not carried',
        reason: 'dev-only review harness',
        pinnedCommit: PIN,
      },
      provenance: 'parsed',
      extractor: 'decisions',
    })
  })

  it('links an exception decision to the exception table', async () => {
    const result = await extractDecisions({ exportDir: goldenExport(), commit: PIN })

    expect(result.edges).toContainEqual({
      id: 'documented_in|shared:Decision/EX-1|nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
      source: 'shared:Decision/EX-1',
      target: 'nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
      relation: 'documented_in',
      props: { citation: 'docs/engagement/face-port-exceptions.md:5' },
      provenance: 'parsed',
    })
  })

  it('turns a provenance comment into a references edge to the cited file', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.edges).toContainEqual({
      id: 'references|nexuus-bot:File/src/main/plugins/render.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
      source: 'nexuus-bot:File/src/main/plugins/render.ts',
      target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
      relation: 'references',
      props: {
        citation: 'src/main/plugins/render.ts:3',
        token: 'nexuusbot/plugins/render.py',
      },
      provenance: 'parsed',
    })
  })

  it('records a citation whose target is missing as an issue and emits no edge for it', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'src/main/mail/mail-core.ts',
      line: 1,
      message: 'Citation target not found in the source export: nexuusbot/mail/gone.py',
    })
    expect(
      result.edges.filter((edge) => edge.source === 'nexuus-bot:File/src/main/mail/mail-core.ts'),
    ).toEqual([])
    expect(result.summary.unresolvedCitations).toBe(1)
  })

  it('records an ambiguous citation as an issue instead of guessing a target', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'src/shared/settings.ts',
      line: 1,
      message: 'Citation target is ambiguous in the source export: settings.py (2 matches)',
    })
    expect(
      result.edges.some((edge) => edge.source === 'nexuus-bot:File/src/shared/settings.ts'),
    ).toBe(false)
  })

  it('resolves a cited package to every file under its directory', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter((edge) => edge.source === 'nexuus-bot:File/src/main/plugins/trust.ts'),
    ).toEqual([
      {
        id: 'references|nexuus-bot:File/src/main/plugins/trust.ts|agent-desk:File/src/nexuusbot/trust/__init__.py',
        source: 'nexuus-bot:File/src/main/plugins/trust.ts',
        target: 'agent-desk:File/src/nexuusbot/trust/__init__.py',
        relation: 'references',
        props: { citation: 'src/main/plugins/trust.ts:3', token: 'nexuusbot/trust' },
        provenance: 'parsed',
      },
      {
        id: 'references|nexuus-bot:File/src/main/plugins/trust.ts|agent-desk:File/src/nexuusbot/trust/verify.py',
        source: 'nexuus-bot:File/src/main/plugins/trust.ts',
        target: 'agent-desk:File/src/nexuusbot/trust/verify.py',
        relation: 'references',
        props: { citation: 'src/main/plugins/trust.ts:3', token: 'nexuusbot/trust' },
        provenance: 'parsed',
      },
    ])
  })

  it('records a citation as unchecked when no source export is given', async () => {
    const result = await extractDecisions({ exportDir: goldenExport(), commit: PIN })

    expect(result.issues).toContainEqual({
      path: 'src/main/plugins/render.ts',
      line: 3,
      message: 'Cannot check citation target without a source export: nexuusbot/plugins/render.py',
    })
    expect(result.edges.some((edge) => edge.relation === 'references')).toBe(false)
  })

  it('does not read a provenance citation out of a string literal', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter((edge) => edge.source === 'nexuus-bot:File/src/main/brief/brief.ts'),
    ).toEqual([])
  })

  it('expands a cited commit into decided_by edges for the files it touched', async () => {
    const file = 'src/main/plugins/render.ts'
    const { repoDir, sha } = commitRepo(file)
    const exportDir = copyGoldenExport()
    writeFileSync(
      join(exportDir, 'docs/engagement/decisions.md'),
      [
        '| # | Date | Decision | Why |',
        '|---|---|---|---|',
        `| D9 | 2026-12-08 | Recorded in ${sha}. | why |`,
        '',
      ].join('\n'),
    )

    const result = await extractDecisions({
      exportDir,
      git: gitOf({ 'nexuus-bot': repoDir }),
      commit: PIN,
    })

    expect(result.edges).toContainEqual({
      id: `decided_by|nexuus-bot:File/${file}|shared:Decision/D9`,
      source: `nexuus-bot:File/${file}`,
      target: 'shared:Decision/D9',
      relation: 'decided_by',
      props: { citation: 'docs/engagement/decisions.md:3', commits: [sha] },
      provenance: 'parsed',
    })
    expect(result.summary.resolvedCommits).toBe(1)
  })

  it('records a commit-touched file missing from the export as an issue', async () => {
    const { repoDir, sha } = commitRepo('src/removed/gone.ts')
    const exportDir = copyGoldenExport()
    writeFileSync(
      join(exportDir, 'docs/engagement/decisions.md'),
      [
        '| # | Date | Decision | Why |',
        '|---|---|---|---|',
        `| D9 | 2026-12-08 | Recorded in ${sha}. | why |`,
        '',
      ].join('\n'),
    )

    const result = await extractDecisions({
      exportDir,
      git: gitOf({ 'nexuus-bot': repoDir }),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/decisions.md',
      line: 3,
      message: `Commit ${sha} touches src/removed/gone.ts, which is not in the export`,
    })
    expect(result.edges.some((edge) => edge.relation === 'decided_by')).toBe(false)
    expect(result.summary.missingCommitFiles).toBe(1)
  })

  it('links the source files an exception names to its Decision', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.edges.filter((edge) => edge.target === 'shared:Decision/EX-1')).toEqual([
      {
        id: 'decided_by|agent-desk:File/frontend/src/face/sheet.css|shared:Decision/EX-1',
        source: 'agent-desk:File/frontend/src/face/sheet.css',
        target: 'shared:Decision/EX-1',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:5',
          token: 'frontend/src/face/sheet.*',
        },
        provenance: 'parsed',
      },
      {
        id: 'decided_by|agent-desk:File/frontend/src/face/sheet.tsx|shared:Decision/EX-1',
        source: 'agent-desk:File/frontend/src/face/sheet.tsx',
        target: 'shared:Decision/EX-1',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:5',
          token: 'frontend/src/face/sheet.*',
        },
        provenance: 'parsed',
      },
    ])
  })

  it('emits one edge when a comment cites the same file twice', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter(
        (edge) => edge.source === 'nexuus-bot:File/src/main/plugins/render-twice.ts',
      ),
    ).toEqual([
      {
        id: 'references|nexuus-bot:File/src/main/plugins/render-twice.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
        source: 'nexuus-bot:File/src/main/plugins/render-twice.ts',
        target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
        relation: 'references',
        props: {
          citation: 'src/main/plugins/render-twice.ts:1',
          token: 'nexuusbot/plugins/render.py',
        },
        provenance: 'parsed',
      },
    ])
  })

  it('emits exactly the expected nodes for the golden fixture', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    const expected: Node[] = [
      {
        id: 'nexuus-bot:Doc/docs/engagement/decisions.md',
        repo: 'nexuus-bot',
        kind: 'Doc',
        label: 'Decisions log',
        file: 'docs/engagement/decisions.md',
        line: 1,
        props: { role: 'decisions_log' },
        provenance: 'parsed',
        extractor: 'decisions',
      },
      {
        id: 'nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
        repo: 'nexuus-bot',
        kind: 'Doc',
        label: 'Face port exceptions',
        file: 'docs/engagement/face-port-exceptions.md',
        line: 1,
        props: { role: 'exception_table' },
        provenance: 'parsed',
        extractor: 'decisions',
      },
      d1,
      {
        id: 'shared:Decision/D2',
        repo: 'shared',
        kind: 'Decision',
        label: 'D2',
        file: 'docs/engagement/decisions.md',
        line: 6,
        props: {
          source: 'decisions_log',
          decisionId: 'D2',
          date: '2026-12-08',
          decision: 'See #35 and #59; merged as `ce4f73a`.',
          why: 'Two tickets in one row.',
          tickets: [35, 59],
          commits: ['ce4f73a'],
          pinnedCommit: PIN,
        },
        provenance: 'parsed',
        extractor: 'decisions',
      },
      {
        id: 'shared:Decision/D70',
        repo: 'shared',
        kind: 'Decision',
        label: 'D70',
        file: 'docs/engagement/decisions.md',
        line: 7,
        props: {
          source: 'decisions_log',
          decisionId: 'D70',
          date: '2026-12-08',
          decision:
            "**One canonical ask contract** (commit `888bc6b`). Resolved disagreements: `requestId` (not `correlationId`), `name` (not `displayName`), and #42's invented `type: 'sources' | 'action' | 'complete'` removed.",
          why: "spec-reconciler; advisor's cross-PR drift warning.",
          tickets: [42],
          commits: ['888bc6b'],
          pinnedCommit: PIN,
        },
        provenance: 'parsed',
        extractor: 'decisions',
      },
      {
        id: 'shared:Decision/D99',
        repo: 'shared',
        kind: 'Decision',
        label: 'D99',
        file: 'docs/engagement/decisions.md',
        line: 8,
        props: {
          source: 'decisions_log',
          decisionId: 'D99',
          date: '2026-12-10',
          decision:
            '**#195 puts the packaged app icon on a solid dark canvas.** The face is inset on a full-bleed `#060609` background.',
          why: 'The owner reported the icon rendering white on white on macOS.',
          tickets: [195],
          commits: [],
          pinnedCommit: PIN,
        },
        provenance: 'parsed',
        extractor: 'decisions',
      },
      {
        id: 'shared:Decision/EX-1',
        repo: 'shared',
        kind: 'Decision',
        label: 'EX-1',
        file: 'docs/engagement/face-port-exceptions.md',
        line: 5,
        props: {
          source: 'exception_table',
          row: 1,
          item: '`sheet.tsx` + `sheet.css`',
          where: '`frontend/src/face/sheet.*`',
          decision: 'not carried',
          reason: 'dev-only review harness',
          pinnedCommit: PIN,
        },
        provenance: 'parsed',
        extractor: 'decisions',
      },
      {
        id: 'shared:Decision/EX-2',
        repo: 'shared',
        kind: 'Decision',
        label: 'EX-2',
        file: 'docs/engagement/face-port-exceptions.md',
        line: 6,
        props: {
          source: 'exception_table',
          row: 2,
          item: 'Phone-strip rules',
          where: '`shell.css:110-112`',
          decision: 'not carried',
          reason: 'the target has no phone strip',
          pinnedCommit: PIN,
        },
        provenance: 'parsed',
        extractor: 'decisions',
      },
      {
        id: 'shared:Decision/EX-3',
        repo: 'shared',
        kind: 'Decision',
        label: 'EX-3',
        file: 'docs/engagement/face-port-exceptions.md',
        line: 7,
        props: {
          source: 'exception_table',
          row: 3,
          item: '`face-pass.test.ts`',
          where: '`frontend/src/test/`',
          decision: 'not carried',
          reason: 'the source dashboard does not exist in the target',
          pinnedCommit: PIN,
        },
        provenance: 'parsed',
        extractor: 'decisions',
      },
      {
        id: 'shared:Decision/EX-4',
        repo: 'shared',
        kind: 'Decision',
        label: 'EX-4',
        file: 'docs/engagement/face-port-exceptions.md',
        line: 8,
        props: {
          source: 'exception_table',
          row: 4,
          item: 'Button and busy hooks',
          where: '`components/{Button,useBusy}.ts`',
          decision: 'replaced in C',
          reason: 'no shared busy primitive',
          pinnedCommit: PIN,
        },
        provenance: 'parsed',
        extractor: 'decisions',
      },
      {
        id: 'shared:Decision/EX-5',
        repo: 'shared',
        kind: 'Decision',
        label: 'EX-5',
        file: 'docs/engagement/face-port-exceptions.md',
        line: 9,
        props: {
          source: 'exception_table',
          row: 5,
          item: 'Window icon',
          where: 'BrowserWindow',
          decision: 'done in slice A',
          reason: 'the bundle icon is used',
          pinnedCommit: PIN,
        },
        provenance: 'parsed',
        extractor: 'decisions',
      },
    ]

    expect(result.nodes).toEqual(expected)
  })

  it('emits exactly the expected edges and summary for the golden fixture', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    const expected: Edge[] = [
      {
        id: 'decided_by|agent-desk:File/frontend/src/components/Button.tsx|shared:Decision/EX-4',
        source: 'agent-desk:File/frontend/src/components/Button.tsx',
        target: 'shared:Decision/EX-4',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:8',
          token: 'components/Button.ts',
        },
        provenance: 'parsed',
      },
      {
        id: 'decided_by|agent-desk:File/frontend/src/components/useBusy.ts|shared:Decision/EX-4',
        source: 'agent-desk:File/frontend/src/components/useBusy.ts',
        target: 'shared:Decision/EX-4',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:8',
          token: 'components/useBusy.ts',
        },
        provenance: 'parsed',
      },
      {
        id: 'decided_by|agent-desk:File/frontend/src/face/sheet.css|shared:Decision/EX-1',
        source: 'agent-desk:File/frontend/src/face/sheet.css',
        target: 'shared:Decision/EX-1',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:5',
          token: 'frontend/src/face/sheet.*',
        },
        provenance: 'parsed',
      },
      {
        id: 'decided_by|agent-desk:File/frontend/src/face/sheet.tsx|shared:Decision/EX-1',
        source: 'agent-desk:File/frontend/src/face/sheet.tsx',
        target: 'shared:Decision/EX-1',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:5',
          token: 'frontend/src/face/sheet.*',
        },
        provenance: 'parsed',
      },
      {
        id: 'decided_by|agent-desk:File/frontend/src/shell/shell.css|shared:Decision/EX-2',
        source: 'agent-desk:File/frontend/src/shell/shell.css',
        target: 'shared:Decision/EX-2',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:6',
          token: 'shell.css',
          lines: '110-112',
        },
        provenance: 'parsed',
      },
      {
        id: 'decided_by|agent-desk:File/frontend/src/test/face-pass.test.tsx|shared:Decision/EX-3',
        source: 'agent-desk:File/frontend/src/test/face-pass.test.tsx',
        target: 'shared:Decision/EX-3',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:7',
          token: 'frontend/src/test',
        },
        provenance: 'parsed',
      },
      {
        id: 'documented_in|shared:Decision/D1|nexuus-bot:Doc/docs/engagement/decisions.md',
        source: 'shared:Decision/D1',
        target: 'nexuus-bot:Doc/docs/engagement/decisions.md',
        relation: 'documented_in',
        props: { citation: 'docs/engagement/decisions.md:5' },
        provenance: 'parsed',
      },
      {
        id: 'documented_in|shared:Decision/D2|nexuus-bot:Doc/docs/engagement/decisions.md',
        source: 'shared:Decision/D2',
        target: 'nexuus-bot:Doc/docs/engagement/decisions.md',
        relation: 'documented_in',
        props: { citation: 'docs/engagement/decisions.md:6' },
        provenance: 'parsed',
      },
      {
        id: 'documented_in|shared:Decision/D70|nexuus-bot:Doc/docs/engagement/decisions.md',
        source: 'shared:Decision/D70',
        target: 'nexuus-bot:Doc/docs/engagement/decisions.md',
        relation: 'documented_in',
        props: { citation: 'docs/engagement/decisions.md:7' },
        provenance: 'parsed',
      },
      {
        id: 'documented_in|shared:Decision/D99|nexuus-bot:Doc/docs/engagement/decisions.md',
        source: 'shared:Decision/D99',
        target: 'nexuus-bot:Doc/docs/engagement/decisions.md',
        relation: 'documented_in',
        props: { citation: 'docs/engagement/decisions.md:8' },
        provenance: 'parsed',
      },
      {
        id: 'documented_in|shared:Decision/EX-1|nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
        source: 'shared:Decision/EX-1',
        target: 'nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
        relation: 'documented_in',
        props: { citation: 'docs/engagement/face-port-exceptions.md:5' },
        provenance: 'parsed',
      },
      {
        id: 'documented_in|shared:Decision/EX-2|nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
        source: 'shared:Decision/EX-2',
        target: 'nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
        relation: 'documented_in',
        props: { citation: 'docs/engagement/face-port-exceptions.md:6' },
        provenance: 'parsed',
      },
      {
        id: 'documented_in|shared:Decision/EX-3|nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
        source: 'shared:Decision/EX-3',
        target: 'nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
        relation: 'documented_in',
        props: { citation: 'docs/engagement/face-port-exceptions.md:7' },
        provenance: 'parsed',
      },
      {
        id: 'documented_in|shared:Decision/EX-4|nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
        source: 'shared:Decision/EX-4',
        target: 'nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
        relation: 'documented_in',
        props: { citation: 'docs/engagement/face-port-exceptions.md:8' },
        provenance: 'parsed',
      },
      {
        id: 'documented_in|shared:Decision/EX-5|nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
        source: 'shared:Decision/EX-5',
        target: 'nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
        relation: 'documented_in',
        props: { citation: 'docs/engagement/face-port-exceptions.md:9' },
        provenance: 'parsed',
      },
      {
        id: 'references|nexuus-bot:File/src/main/plugins/backslash.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
        source: 'nexuus-bot:File/src/main/plugins/backslash.ts',
        target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
        relation: 'references',
        props: {
          citation: 'src/main/plugins/backslash.ts:1',
          token: 'nexuusbot\\plugins\\render.py',
        },
        provenance: 'parsed',
      },
      {
        id: 'references|nexuus-bot:File/src/main/plugins/odd-backticks.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
        source: 'nexuus-bot:File/src/main/plugins/odd-backticks.ts',
        target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
        relation: 'references',
        props: {
          citation: 'src/main/plugins/odd-backticks.ts:2',
          token: 'nexuusbot/plugins/render.py',
        },
        provenance: 'parsed',
      },
      {
        id: 'references|nexuus-bot:File/src/main/plugins/render-twice.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
        source: 'nexuus-bot:File/src/main/plugins/render-twice.ts',
        target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
        relation: 'references',
        props: {
          citation: 'src/main/plugins/render-twice.ts:1',
          token: 'nexuusbot/plugins/render.py',
        },
        provenance: 'parsed',
      },
      {
        id: 'references|nexuus-bot:File/src/main/plugins/render.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
        source: 'nexuus-bot:File/src/main/plugins/render.ts',
        target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
        relation: 'references',
        props: { citation: 'src/main/plugins/render.ts:3', token: 'nexuusbot/plugins/render.py' },
        provenance: 'parsed',
      },
      {
        id: 'references|nexuus-bot:File/src/main/plugins/trust.ts|agent-desk:File/src/nexuusbot/trust/__init__.py',
        source: 'nexuus-bot:File/src/main/plugins/trust.ts',
        target: 'agent-desk:File/src/nexuusbot/trust/__init__.py',
        relation: 'references',
        props: { citation: 'src/main/plugins/trust.ts:3', token: 'nexuusbot/trust' },
        provenance: 'parsed',
      },
      {
        id: 'references|nexuus-bot:File/src/main/plugins/trust.ts|agent-desk:File/src/nexuusbot/trust/verify.py',
        source: 'nexuus-bot:File/src/main/plugins/trust.ts',
        target: 'agent-desk:File/src/nexuusbot/trust/verify.py',
        relation: 'references',
        props: { citation: 'src/main/plugins/trust.ts:3', token: 'nexuusbot/trust' },
        provenance: 'parsed',
      },
      {
        id: 'references|nexuus-bot:File/src/renderer/src/face/face.test.ts|agent-desk:File/frontend/src/test/face.test.ts',
        source: 'nexuus-bot:File/src/renderer/src/face/face.test.ts',
        target: 'agent-desk:File/frontend/src/test/face.test.ts',
        relation: 'references',
        props: {
          citation: 'src/renderer/src/face/face.test.ts:1',
          token: 'frontend/src/test/face.test.ts',
        },
        provenance: 'parsed',
      },
    ]

    expect(result.edges).toEqual(expected)
    expect(result.issues).toEqual([
      {
        path: 'docs/engagement/face-port-exceptions.md',
        line: 9,
        message: 'Exception location BrowserWindow is not in either export',
      },
      {
        path: 'src/main/calendar/calendar-store.ts',
        line: 1,
        message: 'Provenance comment cites no path',
      },
      {
        path: 'src/main/plugins/legacy.ts',
        line: 1,
        message: 'Provenance comment cites no path',
      },
      {
        path: 'src/main/mail/mail-core.ts',
        line: 1,
        message: 'Citation target not found in the source export: nexuusbot/mail/gone.py',
      },
      {
        path: 'src/main/plugins/bad name.ts',
        line: 1,
        message: 'File path cannot form a node id: src/main/plugins/bad name.ts',
      },
      {
        path: 'src/shared/settings.ts',
        line: 1,
        message: 'Citation target is ambiguous in the source export: settings.py (2 matches)',
      },
    ])
    expect(result.summary).toEqual({
      decisionsLogNodes: 4,
      exceptionTableNodes: 5,
      docNodes: 2,
      documentedInEdges: 9,
      provenanceEdges: 7,
      commitEdges: 0,
      exceptionEdges: 6,
      unresolvedCitations: 1,
      ambiguousCitations: 1,
      uncheckedCitations: 0,
      resolvedCommits: 0,
      unresolvedCommits: 0,
      missingCommitFiles: 0,
      failedCommitListings: 0,
      unresolvedExceptionItems: 1,
      invalidFileIds: 1,
      proseOnlyComments: 2,
      issues: 6,
    })
  })

  it('records a malformed exception row as an issue and keeps the other rows', async () => {
    const exportDir = copyGoldenExport()
    appendFileSync(
      join(exportDir, 'docs/engagement/face-port-exceptions.md'),
      '| Broken | only two |\n',
    )

    const result = await extractDecisions({ exportDir, commit: PIN })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/face-port-exceptions.md',
      line: 10,
      message: 'Exception row has 2 cells; expected 4',
    })
    expect(result.nodes.some((node) => node.id === 'shared:Decision/EX-1')).toBe(true)
  })

  it('keeps parsing the decisions log when the exception table is missing', async () => {
    const exportDir = copyGoldenExport()
    rmSync(join(exportDir, 'docs/engagement/face-port-exceptions.md'))

    const result = await extractDecisions({ exportDir, commit: PIN })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/face-port-exceptions.md',
      message: 'Exception table not found in the export',
    })
    expect(result.nodes).toContainEqual(d1)
  })

  it('emits no edge for a ported comment that names no path', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter((edge) => edge.source === 'nexuus-bot:File/src/main/plugins/legacy.ts'),
    ).toEqual([])
  })

  it('reads document content from the export, never from the live repository', async () => {
    const { repoDir } = commitRepo('src/main/plugins/render.ts')
    mkdirSync(join(repoDir, 'docs/engagement'), { recursive: true })
    writeFileSync(
      join(repoDir, 'docs/engagement/decisions.md'),
      '| # | Date | Decision | Why |\n|---|---|---|---|\n| DTRAP | 2026-12-08 | trap | trap |\n',
    )

    const result = await extractDecisions({
      exportDir: copyGoldenExport(),
      git: gitOf({ 'nexuus-bot': repoDir }),
      commit: PIN,
    })

    expect(result.nodes.some((node) => node.id === 'shared:Decision/DTRAP')).toBe(false)
    expect(result.nodes.some((node) => node.id === 'shared:Decision/D1')).toBe(true)
  })

  it('records a commit id that neither repository can resolve as an issue', async () => {
    const { repoDir } = commitRepo('src/main/plugins/render.ts')
    const exportDir = copyGoldenExport()
    writeDecisionsLog(exportDir, ['| D9 | 2026-12-08 | Fixed in deadbee. | why |'])

    const result = await extractDecisions({
      exportDir,
      git: gitOf({ 'nexuus-bot': repoDir }),
      commit: PIN,
    })

    expect(result.summary.unresolvedCommits).toBe(1)
    expect(result.issues).toContainEqual({
      path: 'docs/engagement/decisions.md',
      line: 3,
      message: 'Unresolved commit id: deadbee',
    })
    expect(result.edges.some((edge) => edge.relation === 'decided_by')).toBe(false)
  })

  it('resolves a cited commit in the source repository when the target lacks it', async () => {
    const target = commitRepo('src/main/plugins/render.ts')
    const source = commitRepo('frontend/src/face/sheet.tsx')
    const exportDir = copyGoldenExport()
    writeDecisionsLog(exportDir, [`| D9 | 2026-12-08 | Ported in ${source.sha}. | why |`])

    const result = await extractDecisions({
      exportDir,
      git: gitOf({ 'nexuus-bot': target.repoDir, 'agent-desk': source.repoDir }),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.edges).toContainEqual({
      id: 'decided_by|agent-desk:File/frontend/src/face/sheet.tsx|shared:Decision/D9',
      source: 'agent-desk:File/frontend/src/face/sheet.tsx',
      target: 'shared:Decision/D9',
      relation: 'decided_by',
      props: { citation: 'docs/engagement/decisions.md:3', commits: [source.sha] },
      provenance: 'parsed',
    })
    expect(result.summary.resolvedCommits).toBe(1)
  })

  it('prefers the target repository when a commit is in both', async () => {
    const target = commitRepo('src/main/plugins/render.ts')
    const sourceDir = tempDir()
    git(sourceDir, 'clone', '-q', target.repoDir, '.')
    const exportDir = copyGoldenExport()
    writeDecisionsLog(exportDir, [`| D9 | 2026-12-08 | Ported in ${target.sha}. | why |`])

    const result = await extractDecisions({
      exportDir,
      git: gitOf({ 'nexuus-bot': target.repoDir, 'agent-desk': sourceDir }),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges
        .filter((edge) => edge.target === 'shared:Decision/D9')
        .map((edge) => edge.source),
    ).toEqual(['nexuus-bot:File/src/main/plugins/render.ts'])
  })

  it('does not read a ticket number out of a hex colour', async () => {
    const result = await extractDecisions({ exportDir: goldenExport(), commit: PIN })

    const d99 = result.nodes.find((node) => node.id === 'shared:Decision/D99')
    expect(d99?.props.tickets).toEqual([195])
  })

  it('parses a decisions row whose cells contain escaped pipes', async () => {
    const result = await extractDecisions({ exportDir: goldenExport(), commit: PIN })

    expect(result.nodes).toContainEqual({
      id: 'shared:Decision/D70',
      repo: 'shared',
      kind: 'Decision',
      label: 'D70',
      file: 'docs/engagement/decisions.md',
      line: 7,
      props: {
        source: 'decisions_log',
        decisionId: 'D70',
        date: '2026-12-08',
        decision:
          "**One canonical ask contract** (commit `888bc6b`). Resolved disagreements: `requestId` (not `correlationId`), `name` (not `displayName`), and #42's invented `type: 'sources' | 'action' | 'complete'` removed.",
        why: "spec-reconciler; advisor's cross-PR drift warning.",
        tickets: [42],
        commits: ['888bc6b'],
        pinnedCommit: PIN,
      },
      provenance: 'parsed',
      extractor: 'decisions',
    })
  })

  it('narrows a directory exception to the file its item names', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.edges.filter((edge) => edge.target === 'shared:Decision/EX-3')).toEqual([
      {
        id: 'decided_by|agent-desk:File/frontend/src/test/face-pass.test.tsx|shared:Decision/EX-3',
        source: 'agent-desk:File/frontend/src/test/face-pass.test.tsx',
        target: 'shared:Decision/EX-3',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:7',
          token: 'frontend/src/test',
        },
        provenance: 'parsed',
      },
    ])
  })

  it('expands brace alternatives in an exception location', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter((edge) => edge.target === 'shared:Decision/EX-4').map((edge) => edge.id),
    ).toEqual([
      'decided_by|agent-desk:File/frontend/src/components/Button.tsx|shared:Decision/EX-4',
      'decided_by|agent-desk:File/frontend/src/components/useBusy.ts|shared:Decision/EX-4',
    ])
  })

  it('records an exception location that resolves to nothing as an issue', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/face-port-exceptions.md',
      line: 9,
      message: 'Exception location BrowserWindow is not in either export',
    })
    expect(result.summary.unresolvedExceptionItems).toBe(1)
  })

  it('does not pair backticks across lines or accept tokens with whitespace', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter(
        (edge) => edge.source === 'nexuus-bot:File/src/main/plugins/odd-backticks.ts',
      ),
    ).toEqual([
      {
        id: 'references|nexuus-bot:File/src/main/plugins/odd-backticks.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
        source: 'nexuus-bot:File/src/main/plugins/odd-backticks.ts',
        target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
        relation: 'references',
        props: {
          citation: 'src/main/plugins/odd-backticks.ts:2',
          token: 'nexuusbot/plugins/render.py',
        },
        provenance: 'parsed',
      },
    ])
    expect(
      result.issues.filter((issue) => issue.path === 'src/main/plugins/odd-backticks.ts'),
    ).toEqual([])
  })

  it('counts summary edges from the deduplicated output', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    // render-twice cites render.py twice, so it contributes one edge, not two.
    expect(result.summary.provenanceEdges).toBe(7)
  })

  it('does not treat "exported from" as a port provenance comment', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter((edge) => edge.source === 'nexuus-bot:File/src/main/plugins/exported.ts'),
    ).toEqual([])
  })

  it('accepts a path-like provenance citation without backticks', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter(
        (edge) => edge.source === 'nexuus-bot:File/src/renderer/src/face/face.test.ts',
      ),
    ).toEqual([
      {
        id: 'references|nexuus-bot:File/src/renderer/src/face/face.test.ts|agent-desk:File/frontend/src/test/face.test.ts',
        source: 'nexuus-bot:File/src/renderer/src/face/face.test.ts',
        target: 'agent-desk:File/frontend/src/test/face.test.ts',
        relation: 'references',
        props: {
          citation: 'src/renderer/src/face/face.test.ts:1',
          token: 'frontend/src/test/face.test.ts',
        },
        provenance: 'parsed',
      },
    ])
  })

  it('records a ported comment that cites no path as an issue', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'src/main/calendar/calendar-store.ts',
      line: 1,
      message: 'Provenance comment cites no path',
    })
    expect(result.summary.proseOnlyComments).toBe(2)
  })

  it('does not report a bare prose word as a citation', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.issues.filter((issue) => issue.path === 'src/main/calendar/calendar-store.ts'),
    ).toEqual([
      {
        path: 'src/main/calendar/calendar-store.ts',
        line: 1,
        message: 'Provenance comment cites no path',
      },
    ])
  })

  it('records a file path that cannot form a node id as an issue', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'src/main/plugins/bad name.ts',
      line: 1,
      message: 'File path cannot form a node id: src/main/plugins/bad name.ts',
    })
    expect(
      result.edges.filter((edge) => edge.source === 'nexuus-bot:File/src/main/plugins/bad name.ts'),
    ).toEqual([])
  })

  it('matches a citation written with backslashes', async () => {
    const result = await extractDecisions({
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter(
        (edge) => edge.source === 'nexuus-bot:File/src/main/plugins/backslash.ts',
      ),
    ).toEqual([
      {
        id: 'references|nexuus-bot:File/src/main/plugins/backslash.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
        source: 'nexuus-bot:File/src/main/plugins/backslash.ts',
        target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
        relation: 'references',
        props: {
          citation: 'src/main/plugins/backslash.ts:1',
          token: 'nexuusbot\\plugins\\render.py',
        },
        provenance: 'parsed',
      },
    ])
  })

  it('keeps a multi-part line suffix from an exception location in the edge', async () => {
    const exportDir = copyGoldenExport()
    appendFileSync(
      join(exportDir, 'docs/engagement/face-port-exceptions.md'),
      '| Doc anchor | `docs/adr/0001.md:12:5` | kept | the anchor matters |\n',
    )

    const result = await extractDecisions({ exportDir, exports: exportsOf(), commit: PIN })

    expect(result.edges.filter((edge) => edge.target === 'shared:Decision/EX-6')).toEqual([
      {
        id: 'decided_by|agent-desk:File/docs/adr/0001.md|shared:Decision/EX-6',
        source: 'agent-desk:File/docs/adr/0001.md',
        target: 'shared:Decision/EX-6',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:10',
          token: 'docs/adr/0001.md',
          lines: '12:5',
        },
        provenance: 'parsed',
      },
    ])
  })

  it('records a diff-tree failure after a resolved commit as an issue', async () => {
    const { repoDir, sha } = commitRepo('src/main/plugins/render.ts')
    // Remove the commit's tree object: the commit still resolves, listing fails.
    const tree = git(repoDir, 'cat-file', '-p', sha).split('\n')[0]?.split(' ')[1] ?? ''
    rmSync(join(repoDir, '.git', 'objects', tree.slice(0, 2), tree.slice(2)))
    const exportDir = copyGoldenExport()
    writeDecisionsLog(exportDir, [`| D9 | 2026-12-08 | Ported in ${sha}. | why |`])

    const result = await extractDecisions({
      exportDir,
      git: gitOf({ 'nexuus-bot': repoDir }),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/decisions.md',
      line: 3,
      message: `Could not list the files of commit ${sha}`,
    })
    expect(result.summary.failedCommitListings).toBe(1)
  })

  it('records an exception item file that is not in its location as an issue', async () => {
    const exportDir = copyGoldenExport()
    appendFileSync(
      join(exportDir, 'docs/engagement/face-port-exceptions.md'),
      '| `gone.test.ts` | `frontend/src/test/` | not carried | gone |\n',
    )

    const result = await extractDecisions({ exportDir, exports: exportsOf(), commit: PIN })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/face-port-exceptions.md',
      line: 10,
      message: 'Exception item gone.test.ts is not in frontend/src/test',
    })
    expect(result.edges.filter((edge) => edge.target === 'shared:Decision/EX-6')).toEqual([])
  })

  it('expands a merge commit against its first parent only', async () => {
    const repoDir = tempDir()
    git(repoDir, 'init', '-q', '-b', 'main')
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    writeFileSync(join(repoDir, 'src/base.ts'), 'base\n')
    commitAll(repoDir, 'base')
    git(repoDir, 'checkout', '-q', '-b', 'side')
    writeFileSync(join(repoDir, 'src/side.ts'), 'side\n')
    commitAll(repoDir, 'side')
    git(repoDir, 'checkout', '-q', 'main')
    writeFileSync(join(repoDir, 'src/main.ts'), 'main\n')
    commitAll(repoDir, 'main')
    git(
      repoDir,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      'merge',
      '-q',
      '--no-ff',
      '-m',
      'merge side',
      'side',
    )
    const merge = git(repoDir, 'rev-parse', 'HEAD').trim()

    const exportDir = copyGoldenExport()
    mkdirSync(join(exportDir, 'src'), { recursive: true })
    writeFileSync(join(exportDir, 'src/side.ts'), 'side\n')
    writeFileSync(join(exportDir, 'src/main.ts'), 'main\n')
    writeDecisionsLog(exportDir, [`| D9 | 2026-12-08 | Merged in ${merge}. | why |`])

    const result = await extractDecisions({
      exportDir,
      git: gitOf({ 'nexuus-bot': repoDir }),
      commit: PIN,
    })

    expect(
      result.edges.filter((edge) => edge.relation === 'decided_by').map((edge) => edge.source),
    ).toEqual(['nexuus-bot:File/src/side.ts'])
  })

  it('records a decision id that cannot form a node id as an issue', async () => {
    const exportDir = copyGoldenExport()
    appendFileSync(
      join(exportDir, 'docs/engagement/decisions.md'),
      '| D 3 | 2026-12-08 | spaced id | why |\n',
    )

    const result = await extractDecisions({ exportDir, commit: PIN })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/decisions.md',
      line: 9,
      message: 'Decision id is not addressable: D 3',
    })
    expect(result.nodes.some((node) => node.label === 'D 3')).toBe(false)
  })

  it('records a decisions row without an id as an issue', async () => {
    const exportDir = copyGoldenExport()
    appendFileSync(
      join(exportDir, 'docs/engagement/decisions.md'),
      '|  | 2026-12-08 | no id | why |\n',
    )

    const result = await extractDecisions({ exportDir, commit: PIN })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/decisions.md',
      line: 9,
      message: 'Decision row has no id',
    })
    expect(result.nodes.some((node) => node.id === 'shared:Decision/')).toBe(false)
  })
})
