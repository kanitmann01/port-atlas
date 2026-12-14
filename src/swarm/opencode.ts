import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { ATLAS_CODES } from '../core/errors.ts'
import { addTokenUsage } from '../core/events/log.ts'
import {
  BUNDLE_STDIN_LIMIT_BYTES,
  CliRunner,
  type CliRunnerOptions,
  type CliStreamState,
  FILE_TRANSPORT_MESSAGE,
  failShape,
  failStream,
  parseJsonLine,
  toTokenUsage,
} from './cli-runner.ts'
import { swarmEnvironment } from './env.ts'
import type { Runner, RunnerBundle, RunnerEvent, RunnerOptions } from './runner.ts'

export const OPENCODE_EXECUTABLE = 'opencode'

export { BUNDLE_STDIN_LIMIT_BYTES, FILE_TRANSPORT_MESSAGE }

/**
 * The read-only deny payload, retained unchanged. Honesty record (live smoke,
 * 2026-12-13, opencode v2.5.1 on this machine): env permission config did
 * NOT confine the CLI in either format tried (the adapter's list format and
 * the documented nested `permission` object format): a worktree attempt
 * created the inside file, an outside escape file, and a shell-created file
 * all succeeded. So this payload is not a verified control. Read-only mode
 * relies on the run-folder working directory plus the bundle instruction
 * (the env payload is kept unchanged for whatever partial effect the CLI
 * gives it, and project config discovery stays off), and worktree mode
 * refuses outright below rather than presenting this config as confinement.
 */
export const OPENCODE_PERMISSIONS_DENIED = [
  { action: 'edit', resource: '*', effect: 'deny' },
  { action: 'shell', resource: '*', effect: 'deny' },
] as const

/** Why worktree mode is refused for OpenCode (ticket #149 live smoke). */
export const OPENCODE_WORKTREE_REFUSAL =
  'opencode cannot run in worktree mode: its env permission config was live-tested on v2.5.1 in both list and nested formats and did not confine writes to the worktree (outside and shell writes succeeded)'

/**
 * Variables the adapter itself sets, on top of the inherited allowlist.
 * Always the read-only deny payload above, in every mode that reaches
 * spawn; worktree mode never reaches spawn (see the refusal in `run`).
 */
export function openCodeEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  _options?: RunnerOptions,
): NodeJS.ProcessEnv {
  return {
    ...swarmEnvironment(base),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ permissions: OPENCODE_PERMISSIONS_DENIED }),
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
  }
}

const tokensSchema = z
  .object({
    input: z.number().nonnegative().optional(),
    output: z.number().nonnegative().optional(),
    reasoning: z.number().nonnegative().optional(),
    cache: z
      .object({
        read: z.number().nonnegative().optional(),
        write: z.number().nonnegative().optional(),
      })
      .optional(),
  })
  .passthrough()

/**
 * One line of `opencode run --format json` output. Each line is
 * `{type, timestamp, sessionID, ...}`; the known kinds carry their payload
 * (validated below): text parts have `part.text`, step ends have
 * `part.tokens` and `part.cost`, and an error has `error.message`. Unknown
 * kinds are allowed (the CLI extends its output), but a known kind with a
 * missing payload is invalid.
 */
export const openCodeEnvelopeSchema = z.object({ type: z.string() }).passthrough()

const textLineSchema = z
  .object({ part: z.object({ text: z.string() }).passthrough() })
  .passthrough()
const stepFinishLineSchema = z
  .object({
    part: z
      .object({ tokens: tokensSchema.optional(), cost: z.number().nonnegative().optional() })
      .passthrough(),
  })
  .passthrough()
const errorLineSchema = z
  .object({
    error: z.object({ message: z.string().optional() }).passthrough().optional(),
    part: z
      .object({ error: z.object({ message: z.string().optional() }).passthrough().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough()

export type OpenCodeRunnerOptions = CliRunnerOptions

/**
 * The OpenCode adapter, the first in the detection order.
 *
 * Flags, from `opencode run --help` (OpenCode v2.0.32 on this machine):
 * - `run`: the non-interactive subcommand.
 * - `--format json`: JSON lines on stdout (choices: default, json).
 * - `--file <path>`: "File to attach to the message", used above
 *   BUNDLE_STDIN_LIMIT_BYTES with a path relative to the run folder.
 * - `--model <provider/model#variant>`: only when a model is configured.
 *
 * Mode (ticket #149): read-only (default) runs in the run folder with the
 * deny payload above (not a verified control, see its honesty record).
 * Worktree mode refuses before spawning: the live smoke showed the env
 * permission config does not confine this CLI, in either format.
 *
 * The bundle is never an argument. Below the threshold it is piped on stdin,
 * which `opencode run` reads when stdin is not a terminal and no message
 * argument is given; above it, the bundle is written to the run folder and
 * attached with --file while a fixed short message travels on stdin.
 *
 * Output is untrusted: every stdout line must parse as an OpenCode event, or
 * the run ends in an error event. A non-zero exit is an error, and so is a
 * timeout. A crash or a timeout and a schema failure are treated the same by
 * the caller: the slice is retried once and then marked failed with its reason.
 */
export class OpenCodeRunner implements Runner {
  readonly name = 'opencode'
  private readonly inner: CliRunner

  constructor(options: OpenCodeRunnerOptions = {}) {
    this.inner = new CliRunner(
      {
        name: 'opencode',
        display: 'OpenCode',
        executable: OPENCODE_EXECUTABLE,
        environment: openCodeEnvironment,
        prepare: prepareInvocation,
        parseLine: consumeLine,
      },
      options,
    )
  }

  async detect(): Promise<boolean> {
    return this.inner.detect()
  }

  cancel(): void {
    this.inner.cancel()
  }

  async *run(bundle: RunnerBundle, options: RunnerOptions): AsyncIterable<RunnerEvent> {
    // Worktree mode is refused before spawning (see OPENCODE_WORKTREE_REFUSAL).
    if (options.mode === 'worktree') {
      yield {
        type: 'error',
        code: ATLAS_CODES.runnerModeUnsupported,
        message: OPENCODE_WORKTREE_REFUSAL,
      }
      return
    }
    yield* this.inner.run(bundle, options)
  }
}

function prepareInvocation(bundle: RunnerBundle, options: RunnerOptions) {
  const args = ['run', '--format', 'json']
  const byFile = Buffer.byteLength(bundle.content, 'utf8') > BUNDLE_STDIN_LIMIT_BYTES
  if (byFile) {
    writeFileSync(join(options.cwd, bundle.fileName), bundle.content, 'utf8')
    args.push('--file', bundle.fileName)
  }
  if (options.model !== undefined) args.push('--model', options.model)
  return { args, input: byFile ? FILE_TRANSPORT_MESSAGE : bundle.content }
}

/** Validate one stdout line; returns the event to yield, if any. */
function consumeLine(state: CliStreamState, line: string): RunnerEvent | null {
  const parsed = parseJsonLine(state, line)
  if (parsed === null) return null
  const envelope = openCodeEnvelopeSchema.safeParse(parsed)
  if (!envelope.success) {
    failStream(
      state,
      ATLAS_CODES.runnerOutputInvalid,
      `a line of output is not an OpenCode event: ${line.trim().slice(0, 200)}`,
    )
    return null
  }
  const kind = envelope.data.type
  if (kind === 'text') return consumeText(state, parsed)
  if (kind === 'step_finish') return consumeStepFinish(state, parsed)
  if (kind === 'error') consumeError(state, parsed)
  return null
}

function consumeText(state: CliStreamState, parsed: unknown): RunnerEvent | null {
  const result = textLineSchema.safeParse(parsed)
  if (!result.success) {
    failShape(state, 'OpenCode', 'text', result.error.issues)
    return null
  }
  state.text += result.data.part.text
  return { type: 'message', text: result.data.part.text }
}

function consumeStepFinish(state: CliStreamState, parsed: unknown): RunnerEvent | null {
  const result = stepFinishLineSchema.safeParse(parsed)
  if (!result.success) {
    failShape(state, 'OpenCode', 'step_finish', result.error.issues)
    return null
  }
  if (result.data.part.tokens === undefined) return null
  const raw = result.data.part.tokens
  const step = toTokenUsage({
    input: raw.input,
    output: raw.output,
    reasoning: raw.reasoning,
    cacheRead: raw.cache?.read,
    cacheWrite: raw.cache?.write,
    cost: result.data.part.cost,
  })
  state.usage = state.usage === undefined ? step : addTokenUsage(state.usage, step)
  return { type: 'usage', tokens: step }
}

function consumeError(state: CliStreamState, parsed: unknown): void {
  const result = errorLineSchema.safeParse(parsed)
  if (!result.success) {
    failShape(state, 'OpenCode', 'error', result.error.issues)
    return
  }
  failStream(
    state,
    ATLAS_CODES.runnerFailed,
    result.data.error?.message ?? result.data.part?.error?.message ?? 'OpenCode reported an error',
  )
}
