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
 * Tools are disabled wherever the CLI allows it: OpenCode's permission model
 * (opencode.ai/docs/config) takes an effect per action, so editing files and
 * running shell commands are denied. The document has no project config of
 * its own, and project config discovery is turned off so the run folder cannot
 * pick up anything from the workspace around it.
 */
export const OPENCODE_PERMISSIONS_DENIED = [
  { action: 'edit', resource: '*', effect: 'deny' },
  { action: 'shell', resource: '*', effect: 'deny' },
] as const

/**
 * Worktree permissions (ticket #149 review C1): edit-only, no shell. OpenCode
 * documents ordered permission rules with last-matching-rule-wins
 * (opencode.ai/docs/permissions), and config loaded from the environment
 * appends after shipped defaults, so the scoped allow must come AFTER the
 * edit catch-all deny for it to take effect inside the worktree while every
 * other edit stays denied. Shell is denied outright (no command can widen the
 * edit scope, run git, or run tests), and external_directory is denied so
 * reads and edits outside the worktree are blocked rather than prompted.
 * This proves confinement only to the extent those deny rules are honoured
 * by the installed CLI; project config discovery stays off so no surrounding
 * project config can append looser rules after these.
 */
export function openCodeWorktreePermissions(cwd: string) {
  const scoped = `${cwd.replace(/\\/g, '/')}/**`
  return [
    { action: 'edit', resource: '*', effect: 'deny' },
    { action: 'edit', resource: scoped, effect: 'allow' },
    { action: 'shell', resource: '*', effect: 'deny' },
    { action: 'external_directory', resource: '*', effect: 'deny' },
  ] as const
}

/**
 * Variables the adapter itself sets, on top of the inherited allowlist.
 * The mode decides the permission config: read-only (default) denies edit
 * and shell; worktree is edit-only scoped to the cwd as above, with no shell.
 */
export function openCodeEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  options?: RunnerOptions,
): NodeJS.ProcessEnv {
  const permissions =
    options?.mode === 'worktree'
      ? openCodeWorktreePermissions(options.cwd)
      : OPENCODE_PERMISSIONS_DENIED
  return {
    ...swarmEnvironment(base),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ permissions }),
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
 * Mode (ticket #149): read-only (default) denies edit and shell through the
 * OPENCODE_CONFIG_CONTENT permissions above; worktree is edit-only (see
 * openCodeWorktreePermissions), so this agent cannot run shell commands,
 * git, or tests, and leaves an uncommitted diff for Atlas to capture.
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

  run(bundle: RunnerBundle, options: RunnerOptions): AsyncIterable<RunnerEvent> {
    return this.inner.run(bundle, options)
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
