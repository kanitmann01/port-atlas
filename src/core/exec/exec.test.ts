import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import {
  ExecutableNotFoundError,
  resolveExecutable,
  runCommand,
  unsafeCmdCharacter,
} from './exec.ts'

let dir: string
/** A grandchild left behind by a failing tree-kill test, killed in afterEach. */
let leftoverPid: number | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'port-atlas-exec-'))
})

afterEach(() => {
  if (leftoverPid !== undefined) {
    try {
      process.kill(leftoverPid)
    } catch {
      // already gone
    }
    leftoverPid = undefined
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('unsafeCmdCharacter', () => {
  it.each(['"', '%', '\r', '\n', '\0'])('refuses the character %j', (character) => {
    expect(unsafeCmdCharacter(`a${character}b`)).toBe(character)
  })

  it.each(['plain', 'with space', 'C:\\x\\y', 'a&b', 'a^b', 'a|b', 'a<b', 'a>b', 'p(q)', 'wow!'])(
    'accepts %j',
    (value) => {
      expect(unsafeCmdCharacter(value)).toBeNull()
    },
  )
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
      const args = ['plain', 'with space', 'a&b', 'a^b', 'C:\\dir with space\\']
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

  it('counts output in UTF-8 bytes, not UTF-16 characters', async () => {
    // 20 "é" are 20 characters but 40 UTF-8 bytes, so a 25 byte cap must trip.
    let caught: unknown
    try {
      await runCommand(process.execPath, ['-e', 'process.stdout.write("é".repeat(20))'], {
        maxOutputBytes: 25,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AtlasError)
    expect((caught as AtlasError).code).toBe(ATLAS_CODES.outputLimit)
    expect((caught as AtlasError).message).toContain('bytes')
    expect((caught as AtlasError).preserved).toContain('nothing was written')
  })

  it('stops an endless printer and rejects', async () => {
    await expect(
      runCommand(process.execPath, ['-e', 'setInterval(() => console.log("x".repeat(200)), 5)'], {
        maxOutputBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: ATLAS_CODES.outputLimit })
  }, 20_000)

  it.runIf(process.platform === 'win32')(
    'stops the whole .cmd tool tree at the output cap',
    async () => {
      const stubDir = join(dir, 'tree-bin')
      mkdirSync(stubDir)
      const pidFile = join(dir, 'grandchild.pid')
      writeFileSync(
        join(stubDir, 'grandchild.js'),
        `const { writeFileSync } = require('node:fs')\n` +
          `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))\n` +
          `setInterval(() => console.log('x'.repeat(200)), 5)\n`,
      )
      writeFileSync(join(stubDir, 'endless.cmd'), '@node "%~dp0grandchild.js"\r\n')
      const env = { ...process.env, PATH: `${stubDir}${delimiter}${process.env.PATH ?? ''}` }

      // Without a tree kill the grandchild survives, keeps the pipes open and
      // this promise never settles, so the test times out.
      await expect(runCommand('endless', [], { env, maxOutputBytes: 1024 })).rejects.toMatchObject({
        code: ATLAS_CODES.outputLimit,
      })

      const pid = await waitFor(() => {
        try {
          const value = Number(readFileSync(pidFile, 'utf8'))
          return Number.isInteger(value) && value > 0 ? value : null
        } catch {
          return null
        }
      })
      leftoverPid = pid
      await waitFor(() => {
        try {
          process.kill(pid, 0)
          return null
        } catch {
          return true
        }
      })
      leftoverPid = undefined
    },
    30_000,
  )

  it.runIf(process.platform === 'win32')(
    'refuses a .cmd argument cmd.exe would reinterpret, without running it',
    async () => {
      const stubDir = join(dir, 'guard-bin')
      mkdirSync(stubDir)
      const marker = join(dir, 'ran.txt')
      writeFileSync(join(stubDir, 'guard.cmd'), `@echo ran > "${marker}"\r\n`)
      const env = { ...process.env, PATH: `${stubDir}${delimiter}${process.env.PATH ?? ''}` }

      for (const argument of ['x"&echo INJECTED', '100%PATH%']) {
        let caught: unknown
        try {
          await runCommand('guard', [argument], { env })
        } catch (error) {
          caught = error
        }
        expect(caught).toBeInstanceOf(AtlasError)
        expect((caught as AtlasError).code).toBe(ATLAS_CODES.toolArgument)
        expect((caught as AtlasError).message).toContain('guard')
        expect((caught as AtlasError).why).toContain('cmd.exe')
        expect((caught as AtlasError).fix).toContain('real executable')
        expect((caught as AtlasError).preserved).toContain('nothing was written')
        expect(existsSync(marker)).toBe(false)
      }
    },
  )

  it.runIf(process.platform === 'win32')(
    'turns delayed expansion off in the shim command line',
    async () => {
      const stubDir = join(dir, 'cmdline-bin')
      mkdirSync(stubDir)
      writeFileSync(join(stubDir, 'showcmd.cmd'), '@echo %CMDCMDLINE%\r\n')
      const env = { ...process.env, PATH: `${stubDir}${delimiter}${process.env.PATH ?? ''}` }
      const result = await runCommand('showcmd', [], { env })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('/d /v:off /s /c')
    },
  )

  it('stops a tool that runs past the timeout with the full anatomy', async () => {
    let caught: unknown
    try {
      await runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
        timeoutMs: 500,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AtlasError)
    const error = caught as AtlasError
    expect(error.code).toBe(ATLAS_CODES.toolTimeout)
    expect(error.message).toContain('500')
    expect(error.why).toContain('500')
    expect(error.fix).toBeDefined()
    expect(error.preserved).toContain('nothing was written')
  })

  it.runIf(process.platform === 'win32')(
    'ends the whole tool tree when the timeout passes',
    async () => {
      const stubDir = join(dir, 'timeout-bin')
      mkdirSync(stubDir)
      const pidFile = join(dir, 'sleeper.pid')
      writeFileSync(
        join(stubDir, 'sleeper.js'),
        `const { writeFileSync } = require('node:fs')\n` +
          `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))\n` +
          'setTimeout(() => {}, 60000)\n',
      )
      writeFileSync(join(stubDir, 'sleepy.cmd'), '@node "%~dp0sleeper.js"\r\n')
      const env = { ...process.env, PATH: `${stubDir}${delimiter}${process.env.PATH ?? ''}` }

      // Start the run, wait until the grandchild has really started (it writes
      // its pid first), and only then judge the timeout: a loaded machine must
      // not fail because the child was slow to start.
      const running = runCommand('sleepy', [], { env, timeoutMs: 5000 })
      const pid = await waitFor(() => {
        try {
          const value = Number(readFileSync(pidFile, 'utf8'))
          return Number.isInteger(value) && value > 0 ? value : null
        } catch {
          return null
        }
      })
      leftoverPid = pid

      await expect(running).rejects.toMatchObject({ code: ATLAS_CODES.toolTimeout })
      await waitFor(() => {
        try {
          process.kill(pid, 0)
          return null
        } catch {
          return true
        }
      })
      leftoverPid = undefined
    },
    30_000,
  )
})

/** Poll until the value is not null, or fail after a few seconds. */
async function waitFor<T>(read: () => T | null, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== null) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}
