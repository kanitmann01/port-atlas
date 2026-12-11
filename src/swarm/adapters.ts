import { noAdapterError } from './detect.ts'
import { OpenCodeRunner } from './opencode.ts'
import type { Runner } from './runner.ts'

export interface CreateRunnerOptions {
  env?: NodeJS.ProcessEnv | undefined
}

/**
 * The Runner for a selected runner name. OpenCode is the only adapter in this
 * ticket; issue #13 adds Hermes, pi, Codex and Claude Code here.
 */
export function createRunner(name: string, options: CreateRunnerOptions = {}): Runner {
  if (name === 'opencode') return new OpenCodeRunner(options)
  throw noAdapterError(name)
}
