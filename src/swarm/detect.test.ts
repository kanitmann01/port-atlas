import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { detectRunner, selectRunner } from './detect.ts'

/**
 * An environment whose PATH holds exactly the named fake CLI executables, so
 * detection sees nothing the real machine has installed.
 */
function stubPath(names: readonly string[]): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-stubs-'))
  for (const name of names) {
    const file = join(dir, name)
    writeFileSync(file, '')
    chmodSync(file, 0o755)
  }
  return { PATH: dir }
}

describe('runner detection', () => {
  it('tries OpenCode, Hermes, pi, Codex and Claude Code in that order', () => {
    expect(detectRunner({ env: stubPath([]) })).toBe(null)
    expect(detectRunner({ env: stubPath(['claude']) })).toBe('claude')
    expect(detectRunner({ env: stubPath(['codex', 'claude']) })).toBe('codex')
    expect(detectRunner({ env: stubPath(['pi', 'codex']) })).toBe('pi')
    expect(detectRunner({ env: stubPath(['hermes', 'pi']) })).toBe('hermes')
    expect(detectRunner({ env: stubPath(['opencode', 'hermes']) })).toBe('opencode')
  })

  it('lets an override win, and names unknown or unavailable runners in a coded error', () => {
    const both = stubPath(['opencode', 'hermes'])
    expect(selectRunner({ override: 'opencode', env: both }).name).toBe('opencode')
    expect(selectRunner({ env: both }).name).toBe('opencode')

    const coded = (run: () => unknown, code: string, named: string): AtlasError => {
      try {
        run()
      } catch (error) {
        expect(error).toBeInstanceOf(AtlasError)
        const atlas = error as AtlasError
        expect(atlas.code).toBe(code)
        expect(`${atlas.message} ${atlas.why ?? ''} ${atlas.fix ?? ''}`).toContain(named)
        return atlas
      }
      throw new Error(`expected ${code}`)
    }
    coded(() => selectRunner({ override: 'nope', env: both }), ATLAS_CODES.runnerUnknown, 'nope')
    coded(
      () => selectRunner({ override: 'codex', env: both }),
      ATLAS_CODES.runnerUnavailable,
      'codex',
    )
    // The override wins over detection: Hermes is selected even though
    // OpenCode is first in the order, because it has an adapter now.
    expect(selectRunner({ override: 'hermes', env: both }).name).toBe('hermes')
  })

  it('selects a detected Hermes, pi, Codex or Claude Code CLI, falling through in order', () => {
    expect(selectRunner({ env: stubPath(['claude']) }).name).toBe('claude')
    expect(selectRunner({ env: stubPath(['codex', 'claude']) }).name).toBe('codex')
    expect(selectRunner({ env: stubPath(['pi', 'codex']) }).name).toBe('pi')
    expect(selectRunner({ env: stubPath(['hermes']) }).name).toBe('hermes')
  })

  it('fails when no runner CLI is installed, naming what was looked for', () => {
    try {
      selectRunner({ env: stubPath([]) })
      throw new Error('expected a coded error')
    } catch (error) {
      expect(error).toBeInstanceOf(AtlasError)
      const atlas = error as AtlasError
      expect(atlas.code).toBe(ATLAS_CODES.runnerMissing)
      expect(atlas.message).toContain('No coding-agent CLI was found')
      expect(atlas.why).toContain('opencode, hermes, pi, codex, claude')
      expect(atlas.fix).toContain('hermes')
    }
  })

  it('honours a preferred runner with an adapter instead of falling through to detection', () => {
    expect(selectRunner({ preferred: 'hermes', env: stubPath(['hermes', 'opencode']) }).name).toBe(
      'hermes',
    )
    // A preferred runner that is not installed still fails by name, never
    // silently falling through to a detected CLI.
    try {
      selectRunner({ preferred: 'codex', env: stubPath(['opencode']) })
      throw new Error('expected a coded error')
    } catch (error) {
      expect(error).toBeInstanceOf(AtlasError)
      const atlas = error as AtlasError
      expect(atlas.code).toBe(ATLAS_CODES.runnerUnavailable)
      expect(atlas.message).toContain('preferred runner codex')
      expect(atlas.fix).toContain('atlas.config.json')
    }
  })
})
