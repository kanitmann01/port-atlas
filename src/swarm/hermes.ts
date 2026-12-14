import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { ATLAS_CODES } from '../core/errors.ts'
import {
  BUNDLE_STDIN_LIMIT_BYTES,
  CliRunner,
  type CliRunnerOptions,
  type CliStreamState,
  failStream,
  parseJsonLine,
  toTokenUsage,
} from './cli-runner.ts'
import type { Runner, RunnerBundle, RunnerEvent, RunnerOptions } from './runner.ts'

export const HERMES_EXECUTABLE = 'hermes'

export type HermesRunnerOptions = CliRunnerOptions

/** Why worktree mode is refused for Hermes (ticket #149), named in the error. */
export const HERMES_WORKTREE_REFUSAL =
  'Hermes cannot run in worktree mode: it has no documented tool gating, so its writes cannot be confined to the target worktree'

const envelopeSchema = z.object({ type: z.string() }).passthrough()
const textLineSchema = z.object({ text: z.string() }).passthrough()
const resultLineSchema = z
  .object({
    text: z.string().optional(),
    exit_code: z.number().optional(),
    tokens: z
      .object({
        input: z.number().nonnegative().optional(),
        output: z.number().nonnegative().optional(),
        cache_read: z.number().nonnegative().optional(),
        cache_write: z.number().nonnegative().optional(),
      })
      .passthrough()
      .optional(),
    error: z
      .union([z.string(), z.object({ message: z.string().optional() }).passthrough()])
      .optional(),
  })
  .passthrough()

/**
 * The Hermes adapter (Nous Research hermes-agent), second in the detection
 * order.
 *
 * Flags, from the Hermes CLI commands reference (hermes-agent.nousresearch.com):
 * - `chat --format stream-json`: newline-delimited JSON events on stdout
 *   (`system`, `text`, `tool_use`, `tool_result`, `result`); it implies the
 *   quiet non-interactive mode and rejects `--tui`.
 * - `--query-file <path>`: "Read the query from a file (`-` = stdin)", used
 *   for the bundle: `-` below BUNDLE_STDIN_LIMIT_BYTES, and a file in the
 *   run folder above it. The bundle is never an argument either way.
 * - `--model <provider/model>`: only when a model is configured.
 *
 * Hermes chat has no documented read-only toolset switch (the separate
 * `hermes-agent` runner documents `--disabled-toolsets`, chat does not), so
 * this adapter passes none rather than inventing toolset names: the run
 * folder is still the working directory, and the slice bundle is the
 * instruction that restricts the work. Recorded as an assumption for review.
 *
 * Output is untrusted: every stdout line must parse as a Hermes event, a
 * `result` with a non-zero `exit_code` or an `error` fails the run, and the
 * exit code repeats that verdict.
 */
export class HermesRunner implements Runner {
  readonly name = 'hermes'
  private readonly inner: CliRunner

  constructor(options: HermesRunnerOptions = {}) {
    this.inner = new CliRunner(
      {
        name: 'hermes',
        display: 'Hermes',
        executable: HERMES_EXECUTABLE,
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
    // Worktree mode (ticket #149) is refused before spawning: Hermes chat has
    // no documented tool gating (see the class comment), so there is no way to
    // confine its writes to the target worktree, and this adapter does not
    // fake that safety. Read-only runs are unchanged.
    if (options.mode === 'worktree') {
      yield {
        type: 'error',
        code: ATLAS_CODES.runnerModeUnsupported,
        message: HERMES_WORKTREE_REFUSAL,
      }
      return
    }
    yield* this.inner.run(bundle, options)
  }
}

function prepareInvocation(bundle: RunnerBundle, options: RunnerOptions) {
  const byFile = Buffer.byteLength(bundle.content, 'utf8') > BUNDLE_STDIN_LIMIT_BYTES
  if (byFile) writeFileSync(join(options.cwd, bundle.fileName), bundle.content, 'utf8')
  const args = ['chat', '--query-file', byFile ? bundle.fileName : '-', '--format', 'stream-json']
  if (options.model !== undefined) args.push('--model', options.model)
  return { args, input: byFile ? '' : bundle.content }
}

/** Validate one stdout line; returns the event to yield, if any. */
function consumeLine(state: CliStreamState, line: string): RunnerEvent | null {
  const parsed = parseJsonLine(state, line)
  if (parsed === null) return null
  const envelope = envelopeSchema.safeParse(parsed)
  if (!envelope.success) {
    failStream(
      state,
      ATLAS_CODES.runnerOutputInvalid,
      `a line of output is not a Hermes event: ${line.trim().slice(0, 200)}`,
    )
    return null
  }
  if (envelope.data.type === 'text') return consumeText(state, parsed)
  if (envelope.data.type === 'result') return consumeResult(state, parsed)
  return null
}

function consumeText(state: CliStreamState, parsed: unknown): RunnerEvent | null {
  const result = textLineSchema.safeParse(parsed)
  if (!result.success) {
    failStream(
      state,
      ATLAS_CODES.runnerOutputInvalid,
      `a line of output does not match Hermes's event shape (text): ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    )
    return null
  }
  state.text += result.data.text
  return { type: 'message', text: result.data.text }
}

function consumeResult(state: CliStreamState, parsed: unknown): RunnerEvent | null {
  const result = resultLineSchema.safeParse(parsed)
  if (!result.success) {
    failStream(
      state,
      ATLAS_CODES.runnerOutputInvalid,
      `a line of output does not match Hermes's event shape (result): ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    )
    return null
  }
  const { error } = result.data
  if (error !== undefined || (result.data.exit_code ?? 0) !== 0) {
    failStream(
      state,
      ATLAS_CODES.runnerFailed,
      typeof error === 'string'
        ? error
        : (error?.message ?? `Hermes reported exit code ${result.data.exit_code ?? 'unknown'}`),
    )
    return null
  }
  if (result.data.text !== undefined) state.resultText = result.data.text
  if (result.data.tokens === undefined) return null
  const usage = toTokenUsage({
    input: result.data.tokens.input,
    output: result.data.tokens.output,
    cacheRead: result.data.tokens.cache_read,
    cacheWrite: result.data.tokens.cache_write,
  })
  state.usage = usage
  return { type: 'usage', tokens: usage }
}
