import { z } from 'zod'
import { ATLAS_CODES } from '../core/errors.ts'
import { addTokenUsage } from '../core/events/log.ts'
import {
  CliRunner,
  type CliRunnerOptions,
  type CliStreamState,
  failShape,
  failStream,
  parseJsonLine,
  toTokenUsage,
  warnShape,
  warnStream,
} from './cli-runner.ts'
import type { Runner, RunnerBundle, RunnerEvent, RunnerOptions } from './runner.ts'

export const CODEX_EXECUTABLE = 'codex'

export type CodexRunnerOptions = CliRunnerOptions

const envelopeSchema = z.object({ type: z.string() }).passthrough()
const itemCompletedLineSchema = z
  .object({
    item: z.object({ type: z.literal('agent_message'), text: z.string() }).passthrough(),
  })
  .passthrough()
const turnCompletedLineSchema = z
  .object({
    usage: z
      .object({
        input_tokens: z.number().nonnegative().optional(),
        cached_input_tokens: z.number().nonnegative().optional(),
        output_tokens: z.number().nonnegative().optional(),
        reasoning_output_tokens: z.number().nonnegative().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()
const errorLineSchema = z
  .object({
    message: z.string().optional(),
    error: z.object({ message: z.string().optional() }).passthrough().optional(),
  })
  .passthrough()

/**
 * The Codex adapter, fourth in the detection order.
 *
 * Flags, from the OpenAI Codex non-interactive mode documentation
 * (developers.openai.com/codex/non-interactive-mode):
 * - `exec`: the non-interactive subcommand, judged by its own exit code.
 * - `--json`: stdout becomes a JSON Lines event stream (`thread.started`,
 *   `item.*`, `turn.completed`, `turn.failed`, `error`, ...).
 * - `--sandbox read-only`: the least permission for an automation run; the
 *   agent may inspect but never edit, wherever it is pointed.
 * - `--skip-git-repo-check`: the run folder is a fresh directory, not
 *   necessarily a git repository.
 * - `-`: the documented sentinel that makes stdin the whole prompt, so the
 *   bundle always travels on stdin, never as an argument.
 * - `--model <model>`: only when a model is configured.
 *
 * Output is untrusted: every stdout line must parse as a Codex event,
 * completed agent messages become message events, `turn.completed` carries
 * the usage, and `turn.failed` or a top-level `error` fails the run.
 */
export class CodexRunner implements Runner {
  readonly name = 'codex'
  private readonly inner: CliRunner

  constructor(options: CodexRunnerOptions = {}) {
    this.inner = new CliRunner(
      {
        name: 'codex',
        display: 'Codex',
        executable: CODEX_EXECUTABLE,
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

  run(bundle: RunnerBundle, options: RunnerOptions): AsyncIterable<RunnerEvent> {
    return this.inner.run(bundle, options)
  }
}

function prepareInvocation(bundle: RunnerBundle, options: RunnerOptions) {
  // Worktree mode (ticket #149 review C10) uses Codex's documented
  // workspace-write sandbox instead of read-only: writes are confined to the
  // workspace, which the porting service sets to the isolated target
  // worktree (cwd). workspace-write keeps .git read-only, so this agent
  // cannot commit; it leaves an uncommitted diff for Atlas to capture (the
  // bundle says so, rather than asking it to commit).
  const sandbox = options.mode === 'worktree' ? 'workspace-write' : 'read-only'
  const args = ['exec', '--json', '--sandbox', sandbox, '--skip-git-repo-check']
  if (options.model !== undefined) args.push('--model', options.model)
  args.push('-')
  return { args, input: bundle.content }
}

/** Validate one stdout line; returns the event to yield, if any. */
function consumeLine(state: CliStreamState, line: string): RunnerEvent | null {
  const parsed = parseJsonLine(state, line)
  if (parsed === null) return null
  const envelope = envelopeSchema.safeParse(parsed)
  if (!envelope.success) {
    warnStream(
      state,
      'malformed-line',
      `a line of output is not a Codex event: ${line.trim().slice(0, 200)}`,
    )
    return null
  }
  const kind = envelope.data.type
  if (kind === 'item.completed') return consumeItemCompleted(state, parsed)
  if (kind === 'turn.completed') return consumeTurnCompleted(state, parsed)
  if (kind === 'turn.failed' || kind === 'error') consumeError(state, parsed, kind)
  return null
}

function consumeItemCompleted(state: CliStreamState, parsed: unknown): RunnerEvent | null {
  const loose = z
    .object({ item: z.object({ type: z.string() }).passthrough().optional() })
    .passthrough()
    .safeParse(parsed)
  if (!loose.success || loose.data.item?.type !== 'agent_message') return null
  const result = itemCompletedLineSchema.safeParse(parsed)
  if (!result.success) {
    warnShape(state, 'Codex', 'item.completed', result.error.issues)
    return null
  }
  state.text += result.data.item.text
  return { type: 'message', text: result.data.item.text }
}

function consumeTurnCompleted(state: CliStreamState, parsed: unknown): RunnerEvent | null {
  const result = turnCompletedLineSchema.safeParse(parsed)
  if (!result.success) {
    warnShape(state, 'Codex', 'turn.completed', result.error.issues)
    return null
  }
  if (result.data.usage === undefined) return null
  const usage = toTokenUsage({
    input: result.data.usage.input_tokens,
    output: result.data.usage.output_tokens,
    reasoning: result.data.usage.reasoning_output_tokens,
    cacheRead: result.data.usage.cached_input_tokens,
  })
  state.usage = state.usage === undefined ? usage : addTokenUsage(state.usage, usage)
  return { type: 'usage', tokens: usage }
}

function consumeError(state: CliStreamState, parsed: unknown, kind: string): void {
  const result = errorLineSchema.safeParse(parsed)
  if (!result.success) {
    failShape(state, 'Codex', kind, result.error.issues)
    return
  }
  failStream(
    state,
    ATLAS_CODES.runnerFailed,
    result.data.error?.message ?? result.data.message ?? 'Codex reported an error',
  )
}
