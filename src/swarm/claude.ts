import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { ATLAS_CODES } from '../core/errors.ts'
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
  warnShape,
  warnStream,
} from './cli-runner.ts'
import type { Runner, RunnerBundle, RunnerEvent, RunnerOptions } from './runner.ts'

export const CLAUDE_EXECUTABLE = 'claude'

export type ClaudeRunnerOptions = CliRunnerOptions

const envelopeSchema = z.object({ type: z.string() }).passthrough()
const assistantLineSchema = z
  .object({
    message: z.object({
      content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()),
    }),
  })
  .passthrough()
const resultLineSchema = z
  .object({
    subtype: z.string().optional(),
    is_error: z.boolean().optional(),
    result: z.string().optional(),
    total_cost_usd: z.number().nonnegative().optional(),
    usage: z
      .object({
        input_tokens: z.number().nonnegative().optional(),
        output_tokens: z.number().nonnegative().optional(),
        cache_read_input_tokens: z.number().nonnegative().optional(),
        cache_creation_input_tokens: z.number().nonnegative().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()

/**
 * The Claude Code adapter, last in the detection order.
 *
 * Flags, from the Claude Code CLI reference (docs.claude.com):
 * - `-p` (`--print`): non-interactive mode; piped stdin is the prompt when
 *   no prompt argument is given, so the bundle travels on stdin and never
 *   as an argument.
 * - `--output-format stream-json --verbose`: newline-delimited JSON events
 *   on stdout (`system`, `assistant`, `user`, `result`, ...), with the
 *   final `result` record carrying the answer text, usage and cost.
 * - `--permission-mode plan`: the documented read-only planning mode, so the
 *   agent may inspect (including reading a bundle file in the run folder)
 *   but never edits; this mirrors the OpenCode adapter's denied edits.
 * - `--model <model>`: only when a model is configured.
 *
 * Above BUNDLE_STDIN_LIMIT_BYTES the bundle is written to the run folder
 * and stdin carries the short transport message naming it, which plan mode
 * may read; at any size the bundle content is never on the command line.
 *
 * Output is untrusted: every stdout line must parse as a Claude Code event,
 * assistant text blocks become message events, and a `result` that is an
 * error (or not a success) fails the run with its own text.
 */
export class ClaudeRunner implements Runner {
  readonly name = 'claude'
  private readonly inner: CliRunner

  constructor(options: ClaudeRunnerOptions = {}) {
    this.inner = new CliRunner(
      {
        name: 'claude',
        display: 'Claude Code',
        executable: CLAUDE_EXECUTABLE,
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
  // Worktree mode (ticket #149 review C9) uses Claude Code's documented
  // acceptEdits permission mode instead of plan. acceptEdits auto-approves
  // file edits; it does not auto-approve general bash, so in a porting run
  // this agent edits files only and cannot run shell commands, git, or
  // tests (the bundle says so). No setting-sources pinning flag is used: none
  // appears in this adapter's documented flag patterns above, so none is
  // invented here. Residual risk, recorded for review: Claude Code settings
  // inherited from user or project settings (including any configured
  // additional directories) are not pinned away by this adapter.
  const permissionMode = options.mode === 'worktree' ? 'acceptEdits' : 'plan'
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    permissionMode,
  ]
  if (options.model !== undefined) args.push('--model', options.model)
  const byFile = Buffer.byteLength(bundle.content, 'utf8') > BUNDLE_STDIN_LIMIT_BYTES
  if (!byFile) return { args, input: bundle.content }
  writeFileSync(join(options.cwd, bundle.fileName), bundle.content, 'utf8')
  return {
    args,
    input: `${FILE_TRANSPORT_MESSAGE} The bundle file is ${bundle.fileName} in the working directory.`,
  }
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
      `a line of output is not a Claude Code event: ${line.trim().slice(0, 200)}`,
    )
    return null
  }
  if (envelope.data.type === 'assistant') return consumeAssistant(state, parsed)
  if (envelope.data.type === 'result') return consumeResult(state, parsed)
  return null
}

function consumeAssistant(state: CliStreamState, parsed: unknown): RunnerEvent | null {
  const result = assistantLineSchema.safeParse(parsed)
  if (!result.success) {
    warnShape(state, 'Claude Code', 'assistant', result.error.issues)
    return null
  }
  let text = ''
  for (const block of result.data.message.content) {
    if (block.type !== 'text') continue
    if (block.text === undefined) {
      warnStream(
        state,
        'malformed-assistant',
        "a line of output does not match Claude Code's event shape (assistant): a text block has no text",
      )
      return null
    }
    text += block.text
  }
  if (text === '') return null
  state.text += text
  return { type: 'message', text }
}

function consumeResult(state: CliStreamState, parsed: unknown): RunnerEvent | null {
  const result = resultLineSchema.safeParse(parsed)
  if (!result.success) {
    failShape(state, 'Claude Code', 'result', result.error.issues)
    return null
  }
  if (
    result.data.is_error === true ||
    (result.data.subtype !== undefined && result.data.subtype !== 'success')
  ) {
    failStream(
      state,
      ATLAS_CODES.runnerFailed,
      result.data.result ?? `Claude Code reported a ${result.data.subtype ?? 'failed'} result`,
    )
    return null
  }
  if (result.data.result === undefined) {
    failStream(
      state,
      ATLAS_CODES.runnerOutputInvalid,
      "a line of output does not match Claude Code's event shape (result): a successful result has no result text",
    )
    return null
  }
  state.resultText = result.data.result
  if (result.data.usage === undefined) return null
  const usage = toTokenUsage({
    input: result.data.usage.input_tokens,
    output: result.data.usage.output_tokens,
    cacheRead: result.data.usage.cache_read_input_tokens,
    cacheWrite: result.data.usage.cache_creation_input_tokens,
    cost: result.data.total_cost_usd,
  })
  state.usage = usage
  return { type: 'usage', tokens: usage }
}
