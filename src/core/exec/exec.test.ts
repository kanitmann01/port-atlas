import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ExecutableNotFoundError, resolveExecutable, runCommand } from './exec.ts'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'port-atlas-exec-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('resolveExecutable', () => {
  it('honours PATHEXT on Windows, trying the exact name first', () => {
    writeFileSync(join(dir, 'tool.cmd'), '')
    writeFileSync(join(dir, 'other.exe'), '')
    const options = { path: dir, pathext: '.com;.exe;.cmd', platform: 'win32' as NodeJS.Platform }
    expect(resolveExecutable('tool', options)).toBe(join(dir, 'tool.cmd'))
    expect(resolveExecutable('other', options)).toBe(join(dir, 'other.exe'))
    expect(resolveExecutable('missing', options)).toBeNull()

    writeFileSync(join(dir, 'tool'), '')
    expect(resolveExecutable('tool', options)).toBe(join(dir, 'tool'))
  })

  it('follows PATHEXT order and searches PATH entries in order', () => {
    const first = join(dir, 'first')
    const second = join(dir, 'second')
    mkdirSync(first)
    mkdirSync(second)
    writeFileSync(join(first, 'tool.exe'), '')
    writeFileSync(join(second, 'tool.cmd'), '')
    expect(
      resolveExecutable('tool', {
        path: [first, second].join(';'),
        pathext: '.cmd;.exe',
        platform: 'win32',
      }),
    ).toBe(join(first, 'tool.exe'))
  })

  it('does not treat a directory as an executable', () => {
    mkdirSync(join(dir, 'tool.cmd'))
    expect(resolveExecutable('tool', { path: dir, pathext: '.cmd', platform: 'win32' })).toBeNull()
  })

  it('does not find a file without the execute bit on POSIX', () => {
    writeFileSync(join(dir, 'tool'), '')
    expect(resolveExecutable('tool', { path: dir, platform: 'linux' })).toBeNull()
  })

  it.skipIf(process.platform === 'win32')('finds an executable file on POSIX', () => {
    writeFileSync(join(dir, 'tool'), '')
    chmodSync(join(dir, 'tool'), 0o755)
    expect(resolveExecutable('tool', { path: dir, platform: 'linux' })).toBe(join(dir, 'tool'))
  })

  it('accepts a path with a separator directly', () => {
    const file = join(dir, 'tool.cmd')
    writeFileSync(file, '')
    expect(resolveExecutable(file, { path: '', pathext: '.CMD', platform: 'win32' })).toBe(file)
    expect(resolveExecutable(join(dir, 'nope'), { path: '', platform: 'linux' })).toBeNull()
  })
})

describe('runCommand', () => {
  it('rejects a tool that is not on the PATH', async () => {
    await expect(
      runCommand('port-atlas-no-such-tool', [], { env: { PATH: dir } }),
    ).rejects.toBeInstanceOf(ExecutableNotFoundError)
  })

  it('runs a real executable and returns its exit code and output', async () => {
    // node is a real executable on every machine the suite runs on.
    const result = await runCommand(process.execPath, ['-e', 'console.log("hello")'])
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('hello')

    const failing = await runCommand(process.execPath, ['-e', 'process.exit(3)'])
    expect(failing.code).toBe(3)
  })
})
