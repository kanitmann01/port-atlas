import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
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

  it('runs a plain executable from a path with spaces', async () => {
    const spaced = join(dir, 'plain dir with spaces')
    mkdirSync(spaced)
    if (process.platform === 'win32') {
      // Hardlink node itself so the executable path really contains a space;
      // when the link is not permitted, node's own path is used instead (it
      // lives under "Program Files" on most Windows installs).
      let executable = join(spaced, 'node-copy.exe')
      try {
        linkSync(process.execPath, executable)
      } catch {
        executable = process.execPath
      }
      const result = await runCommand(executable, ['-e', 'console.log("spaced")'])
      expect(result.code).toBe(0)
      expect(result.stdout.trim()).toBe('spaced')
    } else {
      const tool = join(spaced, 'plain-tool')
      writeFileSync(tool, '#!/bin/sh\necho spaced\n')
      chmodSync(tool, 0o755)
      const result = await runCommand(tool, [])
      expect(result.code).toBe(0)
      expect(result.stdout.trim()).toBe('spaced')
    }
  })

  it.skipIf(process.platform !== 'win32')(
    'quotes a .cmd shim in a path with spaces and keeps its arguments intact',
    async () => {
      const spaced = join(dir, 'stub dir with spaces')
      mkdirSync(spaced)
      writeFileSync(join(spaced, 'echo-args.cmd'), '@node "%~dp0echo-args.js" %*\r\n')
      writeFileSync(
        join(spaced, 'echo-args.js'),
        'console.log(JSON.stringify(process.argv.slice(2)))',
      )
      const args = ['plain', 'with space', 'a&b', 'a^b', 'has "quote"', 'C:\\dir with space\\']
      const result = await runCommand('echo-args', args, {
        env: { ...process.env, PATH: `${spaced}${delimiter}${process.env.PATH ?? ''}` },
      })
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual(args)
    },
  )

  it('kills a tool that exceeds the output cap and names it', async () => {
    const stubDir = join(dir, 'loud-bin')
    mkdirSync(stubDir)
    if (process.platform === 'win32') {
      writeFileSync(join(stubDir, 'loud.cmd'), '@node "%~dp0loud.js"\r\n')
      writeFileSync(join(stubDir, 'loud.js'), 'console.log("x".repeat(50000))')
    } else {
      const tool = join(stubDir, 'loud')
      writeFileSync(tool, '#!/usr/bin/env node\nconsole.log("x".repeat(50000))\n')
      chmodSync(tool, 0o755)
    }
    const env = { ...process.env, PATH: `${stubDir}${delimiter}${process.env.PATH ?? ''}` }
    let caught: unknown
    try {
      await runCommand('loud', [], { env, maxOutputBytes: 1024 })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AtlasError)
    expect((caught as AtlasError).code).toBe(ATLAS_CODES.outputLimit)
    expect((caught as AtlasError).message).toContain('loud')
  })
})
