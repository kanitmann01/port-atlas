import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { run } from './index.ts'

/**
 * Every path the adapter opens, recorded at the node:fs boundary (the only
 * thing mocked anywhere: a system boundary, never a module of the project).
 */
const opened = vi.hoisted(() => [] as string[])
/** A path fragment the mocked fs fails on, to exercise the adapter's error paths. */
const failing = vi.hoisted(() => ({ path: null as string | null }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const failIfAsked = (target: unknown): void => {
    if (failing.path !== null && String(target).includes(failing.path)) {
      throw Object.assign(new Error(`EACCES: permission denied, open '${String(target)}'`), {
        code: 'EACCES',
      })
    }
  }
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      failIfAsked(args[0])
      opened.push(resolve(String(args[0])))
      return actual.readFileSync(...args)
    }) as typeof actual.readFileSync,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      failIfAsked(args[0])
      opened.push(resolve(String(args[0])))
      return actual.readdirSync(...args)
    }) as typeof actual.readdirSync,
  }
})

const COMMIT = '4f1c2ab9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3'

const fixture = (name: string): string =>
  fileURLToPath(new URL(`../../../test/fixtures/target-registry/${name}`, import.meta.url))

describe('target registry adapter on malformed input', () => {
  it('records an issue when an in-effect setting is not defined and keeps the defined one', async () => {
    const output = await run({
      targetName: 'nexuus-bot',
      exportDir: fixture('malformed-in-effect'),
      commit: COMMIT,
    })

    expect(output.issues).toEqual([
      {
        path: 'src/shared/settings.ts',
        line: 7,
        message: 'setting ghost_setting is in effect but not defined',
      },
    ])
    expect(output.nodes.map((node) => [node.id, node.props])).toEqual([
      ['nexuus-bot:Setting/mail_enabled', { kind: 'boolean', defaultValue: false, inEffect: true }],
    ])
  })

  it('records a parse issue with its path and line and keeps the rest of the export', async () => {
    const output = await run({
      targetName: 'nexuus-bot',
      exportDir: fixture('malformed-syntax'),
      commit: COMMIT,
    })

    expect(output.issues).toHaveLength(1)
    expect(output.issues[0]).toMatchObject({ path: 'src/shared/broken.ts', line: 3 })
    expect(output.issues[0]?.message).toMatch(/^could not parse: /)
    expect(output.nodes.map((node) => node.id)).toEqual(['nexuus-bot:IpcChannel/app:get-version'])
  })

  it('records an issue for a channel entry that is not a string literal', async () => {
    const output = await run({
      targetName: 'nexuus-bot',
      exportDir: fixture('malformed-channel-value'),
      commit: COMMIT,
    })

    expect(output.issues).toEqual([
      {
        path: 'src/shared/ipc-channels.ts',
        line: 3,
        message: 'IPC_CHANNELS entry brokenEntry is not a string literal',
      },
    ])
    expect(output.nodes.map((node) => node.id)).toEqual(['nexuus-bot:IpcChannel/app:get-version'])
  })

  it('records an issue for a preload mapping to an unknown channel key', async () => {
    const output = await run({
      targetName: 'nexuus-bot',
      exportDir: fixture('malformed-preload'),
      commit: COMMIT,
    })

    expect(output.issues).toEqual([
      {
        path: 'src/preload/index.ts',
        line: 6,
        message: 'preload method desk.unknown maps to unknown channel key missingChannel',
      },
    ])
    expect(output.nodes.map((node) => node.id)).toEqual(['nexuus-bot:IpcChannel/known:channel'])
  })

  it('records an issue for a call site using a method the preload does not expose', async () => {
    const output = await run({
      targetName: 'nexuus-bot',
      exportDir: fixture('malformed-call'),
      commit: COMMIT,
    })

    expect(output.issues).toEqual([
      {
        path: 'src/renderer/src/App.tsx',
        line: 7,
        message: 'call site uses unknown preload method desk.missing',
      },
    ])
    expect(output.nodes.map((node) => node.id)).toEqual([
      'nexuus-bot:Action/call/desk.known@src/renderer/src/App.tsx:4',
      'nexuus-bot:IpcChannel/known:channel',
    ])
  })

  it('records an issue for a handler registering an unknown channel key', async () => {
    const output = await run({
      targetName: 'nexuus-bot',
      exportDir: fixture('malformed-handler'),
      commit: COMMIT,
    })

    expect(output.issues).toEqual([
      {
        path: 'src/main/ipc.ts',
        line: 6,
        message: 'handler registers unknown channel key missingChannel',
      },
    ])
    expect(output.nodes.map((node) => node.id)).toEqual([
      'nexuus-bot:Action/handler/known:channel',
      'nexuus-bot:IpcChannel/known:channel',
    ])
  })

  it('reads every setting entry shape and an array of in-effect keys', async () => {
    const output = await run({
      targetName: 'nexuus-bot',
      exportDir: fixture('setting-shapes'),
      commit: COMMIT,
    })

    expect(output.nodes.map((node) => [node.id, node.props])).toEqual([
      ['nexuus-bot:Setting/llm_base', { kind: 'text', defaultValue: '', inEffect: false }],
      [
        'nexuus-bot:Setting/llm_key',
        { kind: 'secret', defaultValue: '', secretName: 'ai-provider-key', inEffect: true },
      ],
      [
        'nexuus-bot:Setting/object_form',
        {
          kind: 'text',
          defaultValue: 'plain',
          options: ['a', 'b'],
          secretName: 'not-a-secret',
          inEffect: false,
        },
      ],
    ])
    expect(output.issues).toEqual([])
  })

  it('records an issue when a file cannot be read and keeps the rest', async () => {
    failing.path = 'unreadable.ts'
    try {
      const output = await run({
        targetName: 'nexuus-bot',
        exportDir: fixture('malformed-read'),
        commit: COMMIT,
      })

      expect(output.nodes.map((node) => node.id)).toEqual(['nexuus-bot:IpcChannel/app:get-version'])
      expect(output.issues).toHaveLength(1)
      expect(output.issues[0]).toMatchObject({ path: 'src/shared/unreadable.ts' })
      expect(output.issues[0]?.message).toMatch(/^could not read: /)
    } finally {
      failing.path = null
    }
  })

  it('records an issue when a directory cannot be listed and keeps the rest', async () => {
    failing.path = 'locked'
    try {
      const output = await run({
        targetName: 'nexuus-bot',
        exportDir: fixture('malformed-read'),
        commit: COMMIT,
      })

      expect(output.nodes.map((node) => node.id)).toEqual(['nexuus-bot:IpcChannel/app:get-version'])
      expect(output.issues).toHaveLength(1)
      expect(output.issues[0]).toMatchObject({ path: 'src/shared/locked' })
      expect(output.issues[0]?.message).toMatch(/^could not read directory: /)
    } finally {
      failing.path = null
    }
  })

  it('records an issue and drops a node whose id is not valid', async () => {
    const output = await run({
      targetName: 'nexuus-bot',
      exportDir: fixture('malformed-id'),
      commit: COMMIT,
    })

    expect(output.nodes.map((node) => node.id)).toEqual(['nexuus-bot:IpcChannel/good:channel'])
    expect(output.issues).toHaveLength(1)
    expect(output.issues[0]).toMatchObject({ path: 'src/shared/ipc-channels.ts', line: 3 })
    expect(output.issues[0]?.message).toMatch(/^invalid node nexuus-bot:IpcChannel\/has space: /)
  })

  it('records an issue when two facts share an id but disagree', async () => {
    const output = await run({
      targetName: 'nexuus-bot',
      exportDir: fixture('conflicting-channel'),
      commit: COMMIT,
    })

    expect(output.nodes.map((node) => [node.id, node.props])).toEqual([
      ['nexuus-bot:IpcChannel/same:channel', { key: 'first', channel: 'same:channel' }],
    ])
    expect(output.issues).toEqual([
      {
        path: 'src/shared/ipc-channels.ts',
        line: 3,
        message: 'conflicting node nexuus-bot:IpcChannel/same:channel',
      },
    ])
  })

  describe('file access', () => {
    it('opens only files under the export directory, never the live repository', async () => {
      opened.length = 0
      const exportDir = resolve(fixture('ipc-channels'))

      await run({ targetName: 'nexuus-bot', exportDir, commit: COMMIT })

      expect(opened.length).toBeGreaterThan(0)
      for (const file of opened) {
        expect(file === exportDir || file.startsWith(exportDir + sep)).toBe(true)
      }
    })
  })
})
