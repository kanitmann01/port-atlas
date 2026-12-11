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
    // The override wins over detection: Hermes is named even though OpenCode is first.
    coded(
      () => selectRunner({ override: 'hermes', env: both }),
      ATLAS_CODES.runnerNoAdapter,
      'hermes',
    )
  })

  it('fails a detected CLI with no adapter yet, naming it and how to choose OpenCode', () => {
    try {
      selectRunner({ env: stubPath(['hermes']) })
      throw new Error('expected a coded error')
    } catch (error) {
      expect(error).toBeInstanceOf(AtlasError)
      const atlas = error as AtlasError
      expect(atlas.code).toBe(ATLAS_CODES.runnerNoAdapter)
      expect(atlas.message).toContain('hermes')
      expect(`${atlas.why ?? ''} ${atlas.fix ?? ''}`).toContain('#13')
      expect(atlas.fix).toContain('--runner opencode')
    }
  })

  it('fails when no runner CLI is installed', () => {
    try {
      selectRunner({ env: stubPath([]) })
      throw new Error('expected a coded error')
    } catch (error) {
      expect((error as AtlasError).code).toBe(ATLAS_CODES.runnerMissing)
    }
  })

  it('fails a preferred runner with no adapter instead of falling through to detection', () => {
    try {
      selectRunner({ preferred: 'hermes', env: stubPath(['hermes', 'opencode']) })
      throw new Error('expected a coded error')
    } catch (error) {
      expect(error).toBeInstanceOf(AtlasError)
      const atlas = error as AtlasError
      expect(atlas.code).toBe(ATLAS_CODES.runnerNoAdapter)
      expect(atlas.message).toContain('preferred runner hermes')
      expect(atlas.fix).toContain('--runner opencode')
      expect(atlas.fix).toContain('atlas.config.json')
    }
  })
})
