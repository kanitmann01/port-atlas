import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { git, initRepo } from '../cli/seam.test-utils.ts'
import {
  exportCommit,
  gitCapability,
  gitHead,
  isGitRepository,
  originRepository,
  parseGitHubRemote,
  resolveCommit,
} from './git.ts'

let dir: string
let repo: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'port-atlas-git-'))
  repo = join(dir, 'repo')
  initRepo(repo, { 'src/app.py': 'one\n' })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('read-only plumbing', () => {
  it('reads HEAD and resolves revisions', async () => {
    const head = await gitHead(repo)
    expect(head).toMatch(/^[0-9a-f]{40}$/)
    expect(await resolveCommit(repo, 'HEAD')).toBe(head)
    expect(await resolveCommit(repo, head.slice(0, 7))).toBe(head)
    await expect(resolveCommit(repo, 'deadbeef')).rejects.toMatchObject({ name: 'GitError' })
  })

  it('tells a repository from a plain directory', async () => {
    expect(await isGitRepository(repo)).toBe(true)
    const plain = join(dir, 'plain')
    mkdirSync(plain)
    expect(await isGitRepository(plain)).toBe(false)
  })

  it('reads the origin remote, without one returning null', async () => {
    expect(await originRepository(repo)).toBeNull()
    git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/widget.git')
    expect(await originRepository(repo)).toEqual({ owner: 'acme', name: 'widget' })
  })
})

describe('parseGitHubRemote', () => {
  it.each([
    ['https://github.com/kanitmann01/agent-desk.git', { owner: 'kanitmann01', name: 'agent-desk' }],
    ['https://github.com/kanitmann01/agent-desk', { owner: 'kanitmann01', name: 'agent-desk' }],
    ['git@github.com:kanitmann01/nexuus-bot.git', { owner: 'kanitmann01', name: 'nexuus-bot' }],
    ['ssh://git@github.com/kanitmann01/nexuus-bot', { owner: 'kanitmann01', name: 'nexuus-bot' }],
    ['https://gitlab.com/acme/widget.git', null],
    ['not a url', null],
  ])('parses %s', (url, expected) => {
    expect(parseGitHubRemote(url)).toEqual(expected)
  })
})

describe('exportCommit', () => {
  it('exports the pinned tree only, never the working tree', async () => {
    const first = await gitHead(repo)
    writeFileSync(join(repo, 'src/app.py'), 'two\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'two')
    const second = await gitHead(repo)
    writeFileSync(join(repo, 'src/app.py'), 'work in progress\n')
    writeFileSync(join(repo, 'src/untracked.py'), 'extra\n')

    const exportHead = join(dir, 'export-head')
    await exportCommit(repo, second, exportHead)
    expect(readFileSync(join(exportHead, 'src/app.py'), 'utf8').replace(/\r\n/g, '\n')).toBe(
      'two\n',
    )
    expect(() => readFileSync(join(exportHead, 'src/untracked.py'))).toThrow()

    const exportFirst = join(dir, 'export-first')
    await exportCommit(repo, first, exportFirst)
    expect(readFileSync(join(exportFirst, 'src/app.py'), 'utf8').replace(/\r\n/g, '\n')).toBe(
      'one\n',
    )
    expect(await gitHead(repo)).toBe(second)
  })

  it('replaces the destination and fails on an unknown commit', async () => {
    const dest = join(dir, 'export')
    mkdirSync(dest)
    writeFileSync(join(dest, 'leftover.txt'), 'stale\n')
    await exportCommit(repo, await gitHead(repo), dest)
    expect(() => readFileSync(join(dest, 'leftover.txt'))).toThrow()
    await expect(exportCommit(repo, 'deadbeef', join(dir, 'export2'))).rejects.toMatchObject({
      name: 'GitError',
    })
  })
})

describe('gitCapability', () => {
  it('resolves a commit and lists a merge against its first parent only', async () => {
    const capability = gitCapability(repo)
    const trunk = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')
    git(repo, 'checkout', '-q', '-b', 'side')
    writeFileSync(join(repo, 'src/side.py'), 'side\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'side')
    git(repo, 'checkout', '-q', trunk)
    writeFileSync(join(repo, 'src/trunk.py'), 'trunk\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'trunk')
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side')
    const merge = git(repo, 'rev-parse', 'HEAD')

    expect(await capability.resolveCommit('HEAD')).toBe(merge)
    expect(await capability.touchedFiles(merge)).toEqual(['src/side.py'])
  })

  it('resolves an unknown revision to null and cannot list its files', async () => {
    const capability = gitCapability(repo)

    expect(await capability.resolveCommit('deadbeef')).toBeNull()
    await expect(capability.touchedFiles('deadbeef')).rejects.toMatchObject({ name: 'GitError' })
  })

  it('refuses an argument that reads as an option, so nothing can write', async () => {
    const capability = gitCapability(repo)
    const output = join(dir, 'written.txt')

    expect(await capability.resolveCommit(`--output=${output}`)).toBeNull()
    expect(await capability.touchedFiles(`--output=${output}`)).toEqual([])
    expect(existsSync(output)).toBe(false)
  })
})
