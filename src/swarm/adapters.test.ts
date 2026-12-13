import { describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { createRunner } from './adapters.ts'
import { ClaudeRunner } from './claude.ts'
import { CodexRunner } from './codex.ts'
import { HermesRunner } from './hermes.ts'
import { OpenCodeRunner } from './opencode.ts'
import { PiRunner } from './pi.ts'

describe('createRunner', () => {
  it('builds the adapter for every runner in the detection order', () => {
    expect(createRunner('opencode')).toBeInstanceOf(OpenCodeRunner)
    expect(createRunner('hermes')).toBeInstanceOf(HermesRunner)
    expect(createRunner('pi')).toBeInstanceOf(PiRunner)
    expect(createRunner('codex')).toBeInstanceOf(CodexRunner)
    expect(createRunner('claude')).toBeInstanceOf(ClaudeRunner)
    for (const name of ['opencode', 'hermes', 'pi', 'codex', 'claude']) {
      expect(createRunner(name).name).toBe(name)
    }
  })

  it('rejects an unknown runner name with the coded error naming the known runners', () => {
    try {
      createRunner('nope')
      throw new Error('expected a coded error')
    } catch (error) {
      expect(error).toBeInstanceOf(AtlasError)
      const atlas = error as AtlasError
      expect(atlas.code).toBe(ATLAS_CODES.runnerUnknown)
      expect(atlas.why).toContain('opencode, hermes, pi, codex, claude')
    }
  })
})
