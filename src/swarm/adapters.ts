import { ClaudeRunner } from './claude.ts'
import { CodexRunner } from './codex.ts'
import { unknownRunnerError } from './detect.ts'
import { HermesRunner } from './hermes.ts'
import { OpenCodeRunner } from './opencode.ts'
import { PiRunner } from './pi.ts'
import type { Runner } from './runner.ts'

export interface CreateRunnerOptions {
  env?: NodeJS.ProcessEnv | undefined
}

/**
 * The Runner for a selected runner name: one adapter per CLI in the fixed
 * detection order (OpenCode, Hermes, pi, Codex, Claude Code). An unknown
 * name is the coded unknown-runner error naming the known runners.
 */
export function createRunner(name: string, options: CreateRunnerOptions = {}): Runner {
  if (name === 'opencode') return new OpenCodeRunner(options)
  if (name === 'hermes') return new HermesRunner(options)
  if (name === 'pi') return new PiRunner(options)
  if (name === 'codex') return new CodexRunner(options)
  if (name === 'claude') return new ClaudeRunner(options)
  throw unknownRunnerError(name)
}
