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
} from './cli-runner.ts'
import type { Runner, RunnerBundle, RunnerEvent, RunnerOptions } from './runner.ts'

export const PI_EXECUTABLE = 'pi'

/**
 * The one message argument pi receives. Pi prepends piped stdin to its first
 * prompt (pi.dev/docs Command Line), so the bundle travels on stdin and this
 * short instruction names it; the bundle itself is never an argument.
 */
export const PI_PROMPT_MESSAGE = 'Follow the bundle given on stdin and answer with JSON only.'

/** Pi's documented read-only review toolset (pi.dev/docs: `--tools read,grep,find,ls`). */
export const PI_READ_ONLY_TOOLS = 'read,grep,find,ls'

/**
 * Why worktree mode is refused for pi (ticket #149 review C2). Pi can include
 * write/edit/bash tools, but a tool-name selection does not confine those
 * tools to the working directory (bash in particular runs anywhere), so a
 * worktree run would not be confined to the isolated target worktree. Pi
 * stays a read-only review runner only.
 */
export const PI_WORKTREE_REFUSAL =
  'pi cannot run in worktree mode: its tool selection does not confine write, edit or bash tools to the target worktree'

export type PiRunnerOptions = CliRunnerOptions

const envelopeSchema = z.object({ type: z.string() }).passthrough()
const textDeltaLineSchema = z
  .object({
    assistantMessageEvent: z
      .object({ type: z.literal('text_delta'), delta: z.string() })
      .passthrough(),
  })
  .passthrough()
const messageEndLineSchema = z
  .object({
    message: z
      .object({
        content: z
          .array(z.object({ type: z.string(), text: z.string().optional() }).passthrough())
          .optional(),
        stopReason: z.string().optional(),
        errorMessage: z.string().optional(),
        usage: z
          .object({
            input: z.number().nonnegative().optional(),
            output: z.number().nonnegative().optional(),
            cacheRead: z.number().nonnegative().optional(),
            cacheWrite: z.number().nonnegative().optional(),
            cost: z.object({ total: z.number().nonnegative().optional() }).passthrough().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough()

/**
 * The pi adapter (earendil-works/pi coding agent), third in the detection
 * order.
 *
 * Flags, from the pi Command Line and CLI Integration docs (pi.dev/docs):
 * - `--mode json`: run the supplied prompts, write JSONL events to stdout
 *   (a session header, then agent and session events), then exit.
 * - `--tools read,grep,find,ls`: the documented read-only review selection,
 *   so the agent cannot edit files or run shell commands.
 * - `--model <provider/model>`: only when a model is configured.
 * - one short message argument, with the bundle piped on stdin, which pi
 *   prepends to its first prompt. Stdin has no command-line size limit, so
 *   the bundle always travels there, at any size.
 *
 * Output is untrusted: every stdout line must parse as a pi event. Streaming
 * `message_update` text deltas become message events, `message_end` replaces
 * the reconstruction with the authoritative message (and its usage), and a
 * message that ended in `error` or `aborted` fails the run. Pi itself exits
 * zero even for a failed response in JSON mode, so the events carry the
 * verdict.
 */
export class PiRunner implements Runner {
  readonly name = 'pi'
  private readonly inner: CliRunner

  constructor(options: PiRunnerOptions = {}) {
    this.inner = new CliRunner(
      {
        name: 'pi',
        display: 'pi',
        executable: PI_EXECUTABLE,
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
    // Worktree mode is refused before spawning (see PI_WORKTREE_REFUSAL).
    if (options.mode === 'worktree') {
      yield {
        type: 'error',
        code: ATLAS_CODES.runnerModeUnsupported,
        message: PI_WORKTREE_REFUSAL,
      }
      return
    }
    yield* this.inner.run(bundle, options)
  }
}

function prepareInvocation(bundle: RunnerBundle, options: RunnerOptions) {
  const args = ['--mode', 'json', '--tools', PI_READ_ONLY_TOOLS]
  if (options.model !== undefined) args.push('--model', options.model)
  args.push(PI_PROMPT_MESSAGE)
  return { args, input: bundle.content }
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
      `a line of output is not a pi event: ${line.trim().slice(0, 200)}`,
    )
    return null
  }
  if (envelope.data.type === 'message_update') return consumeMessageUpdate(state, parsed)
  if (envelope.data.type === 'message_end') return consumeMessageEnd(state, parsed)
  return null
}

function consumeMessageUpdate(state: CliStreamState, parsed: unknown): RunnerEvent | null {
  const loose = z
    .object({
      assistantMessageEvent: z.object({ type: z.string() }).passthrough().optional(),
    })
    .passthrough()
    .safeParse(parsed)
  // Most message_update records carry non-text streaming events (thinking,
  // tool calls); only a text_delta must carry its delta.
  if (!loose.success || loose.data.assistantMessageEvent?.type !== 'text_delta') return null
  const delta = textDeltaLineSchema.safeParse(parsed)
  if (!delta.success) {
    failShape(state, 'pi', 'message_update', delta.error.issues)
    return null
  }
  state.text += delta.data.assistantMessageEvent.delta
  return { type: 'message', text: delta.data.assistantMessageEvent.delta }
}

function consumeMessageEnd(state: CliStreamState, parsed: unknown): RunnerEvent | null {
  const result = messageEndLineSchema.safeParse(parsed)
  if (!result.success) {
    failShape(state, 'pi', 'message_end', result.error.issues)
    return null
  }
  const { message } = result.data
  if (message.stopReason === 'error' || message.stopReason === 'aborted') {
    failStream(
      state,
      ATLAS_CODES.runnerFailed,
      message.errorMessage ?? `pi reported a ${message.stopReason} stop reason`,
    )
    return null
  }
  const text = (message.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
  if (text !== '') state.text = text
  if (message.usage === undefined) return null
  const usage = toTokenUsage({
    input: message.usage.input,
    output: message.usage.output,
    cacheRead: message.usage.cacheRead,
    cacheWrite: message.usage.cacheWrite,
    cost: message.usage.cost?.total,
  })
  state.usage = state.usage === undefined ? usage : addTokenUsage(state.usage, usage)
  return { type: 'usage', tokens: usage }
}
