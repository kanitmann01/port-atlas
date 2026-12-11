import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GitCapability } from '../extract/extractor.ts'
import { gitCapability } from '../extract/git.ts'
import type { Node } from '../shared/contracts.ts'

/** The commit recorded in every Decision node's props in these tests. */
export const PIN = 'a'.repeat(40)

/** The first Decision node of the golden fixture, cited at decisions.md line 5. */
export const d1: Node = {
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
const FIXTURES = join(import.meta.dirname, '..', '..', 'test', 'fixtures', 'decisions')
const tempDirs: string[] = []

export function goldenExport(): string {
  return join(FIXTURES, 'golden', 'export')
}

export function goldenSource(): string {
  return join(FIXTURES, 'golden', 'source')
}

export function exportsOf(): Record<string, string> {
  return { 'agent-desk': goldenSource(), 'nexuus-bot': goldenExport() }
}

export function gitOf(repos: Record<string, string>): Record<string, GitCapability> {
  return Object.fromEntries(Object.entries(repos).map(([name, dir]) => [name, gitCapability(dir)]))
}

export function copyGoldenExport(): string {
  const dir = tempDir()
  cpSync(goldenExport(), dir, { recursive: true })
  return dir
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

/** Stage everything and commit it with a throwaway identity; returns the sha. */
export function commitAll(cwd: string, message: string): string {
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
export function commitRepo(file: string): { repoDir: string; sha: string } {
  const repoDir = tempDir()
  git(repoDir, 'init', '-q')
  mkdirSync(join(repoDir, ...file.split('/').slice(0, -1)), { recursive: true })
  writeFileSync(join(repoDir, ...file.split('/')), 'export {}\n')
  return { repoDir, sha: commitAll(repoDir, 'fixture commit') }
}

/** Replace the decisions log in an export with the given table rows. */
export function writeDecisionsLog(exportDir: string, rows: readonly string[]): void {
  writeFileSync(
    join(exportDir, 'docs/engagement/decisions.md'),
    ['| # | Date | Decision | Why |', '|---|---|---|---|', ...rows, ''].join('\n'),
  )
}

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-decisions-'))
  tempDirs.push(dir)
  return dir
}

/** Remove every temporary directory a test made; call it from afterEach. */
export function cleanupTempDirs(): void {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}
