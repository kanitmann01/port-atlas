import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { delimiter } from 'node:path'
import { createInterface } from 'node:readline'
import type { z } from 'zod'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { type TokenUsage, tokenUsageSchema } from '../core/events/log.ts'
import { resolveExecutable, type ToolCommand, toolCommand } from '../core/exec/exec.ts'
import { swarmEnvironment } from './env.ts'
import {
  DEFAULT_RUNNER_TIMEOUT_MS,
  type Runner,
  type RunnerBundle,
  type RunnerEvent,
  type RunnerOptions,
} from './runner.ts'

/**
 * Bundles up to this size go on standard input; larger ones go to a file in
 * the run folder where the CLI offers a file transport. The threshold sits
 * under the 32,767-character Windows command-line limit, which bounds how
 * much any adapter could ever pass as an argument, and keeps the bundle off
 * the command line entirely: the open-code rule of issue #62 is that the
 * bundle is never an argument, whatever its size.
 */
export const BUNDLE_STDIN_LIMIT_BYTES = 24 * 1024

/** Sent on stdin when the bundle travels as a file, so the CLI has a message. */
export const FILE_TRANSPORT_MESSAGE = 'Read the attached bundle and follow its instructions.'

/**
 * Most named stream warnings stored and emitted for one CLI run (issue #186).
 * Up to this many named warnings are kept, then one clear truncation note
 * is recorded and emitted once; later warnings are only counted. The true
 * total count stays on the stream state and in the ending refusal message,
 * so bounding memory never hides how many malformed lines occurred.
 */
export const MAX_STREAM_WARNINGS = 20

/** Stable warning name for the one note recording that more warnings followed the cap. */
export const WARNINGS_TRUNCATED_NAME = 'warnings-truncated'

export interface CliInvocation {
  args: string[]
  /** What goes on stdin: the bundle, or the short message for the file transport. */
  input: string
}

/** What one CLI's output stream has said so far, in the shape every adapter reads. */
export interface CliStreamState {
  text: string
  /** The CLI's own final text, when it reports one separately from the deltas. */
  resultText: string | undefined
  usage: TokenUsage | undefined
  failure: { code: string; message: string } | null
  /**
   * Named warnings for malformed lines tolerated mid-stream (ticket #178),
   * bounded by MAX_STREAM_WARNINGS plus at most one truncation note
   * (issue #186). The stream loop yields each stored warning as a
   * `warning` event as it is recorded; a stream with warnings but no
   * validated result evidence (text, result text or usage) still ends in
   * a coded refusal.
   */
  warnings: RunnerWarning[]
  /** True total warning count, including warnings after the storage cap. */
  warningCount: number
  /** True once the single truncation note has been stored (and yielded). */
  warningsTruncated: boolean
}

/** One tolerated malformed line: a stable name plus the human detail. */
export interface RunnerWarning {
  name: string
  message: string
}

/** Validate one stdout line; returns the event to yield, if any. */
export type CliLineParser = (state: CliStreamState, line: string) => RunnerEvent | null

export function createStreamState(): CliStreamState {
  return {
    text: '',
    resultText: undefined,
    usage: undefined,
    failure: null,
    warnings: [],
    warningCount: 0,
    warningsTruncated: false,
  }
}

/**
 * Record a tolerated malformed line; the stream loop yields it as a warning
 * event. Storage and emission are capped at MAX_STREAM_WARNINGS named
 * warnings with one truncation note when the cap is exceeded (issue #186).
 */
export function warnStream(state: CliStreamState, name: string, message: string): void {
  state.warningCount += 1
  if (state.warnings.length < MAX_STREAM_WARNINGS) {
    state.warnings.push({ name, message })
    return
  }
  if (!state.warningsTruncated) {
    state.warningsTruncated = true
    state.warnings.push({
      name: WARNINGS_TRUNCATED_NAME,
      message: `more than ${MAX_STREAM_WARNINGS} warnings were recorded; later warnings are not listed and the total is reported in the stream's refusal message`,
    })
  }
}

/**
 * Append one runner warning to a collected `name: message` list with the
 * shared cap (issue #186). Up to MAX_STREAM_WARNINGS named warnings are
 * kept, then one truncation note is recorded once; a truncation note the
 * CLI runner emitted itself is kept as-is instead of duplicated. Shared by
 * porting outcome/event warnings and swarm run slices so every runner path
 * stays bounded even for arbitrary Runner implementations.
 */
export function appendBoundedRunnerWarning(
  warnings: string[],
  warning: { name: string; message: string },
): void {
  if (warning.name === WARNINGS_TRUNCATED_NAME) {
    if (!warnings.some((entry) => entry.startsWith(`${WARNINGS_TRUNCATED_NAME}:`))) {
      warnings.push(`${warning.name}: ${warning.message}`)
    }
    return
  }
  if (warnings.length < MAX_STREAM_WARNINGS) {
    warnings.push(`${warning.name}: ${warning.message}`)
    return
  }
  if (!warnings.some((entry) => entry.startsWith(`${WARNINGS_TRUNCATED_NAME}:`))) {
    warnings.push(
      `${WARNINGS_TRUNCATED_NAME}: further runner warnings were not listed; more than ${MAX_STREAM_WARNINGS} warnings were recorded`,
    )
  }
}

/**
 * Merge two already formatted `name: message` warning lists under the same
 * cap, so a retried attempt cannot concatenate past the limit (issue #186).
 */
export function mergeBoundedRunnerWarnings(
  existing: readonly string[],
  incoming: readonly string[],
): string[] {
  const merged: string[] = []
  for (const entry of [...existing, ...incoming]) {
    const separator = entry.indexOf(': ')
    if (separator === -1) {
      appendBoundedRunnerWarning(merged, { name: 'warning', message: entry })
    } else {
      appendBoundedRunnerWarning(merged, {
        name: entry.slice(0, separator),
        message: entry.slice(separator + 2),
      })
    }
  }
  return merged
}

/** Record a known-kind shape failure as a named warning instead of failing the stream. */
export function warnShape(
  state: CliStreamState,
  label: string,
  kind: string,
  issues: z.ZodError['issues'],
): void {
  warnStream(
    state,
    `malformed-${kind}`,
    `a line of output does not match ${label}'s event shape (${kind}): ${issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')}`,
  )
}

export function failStream(state: CliStreamState, code: string, message: string): void {
  state.failure ??= { code, message }
}

/**
 * A line that is not JSON, or not the CLI's envelope at all, is a named
 * warning (ticket #178), not an automatic stream failure: validated
 * events after it still count, and only a stream ending with warnings
 * and no validated result evidence refuses coded.
 */
export function failShape(
  state: CliStreamState,
  label: string,
  kind: string,
  issues: z.ZodError['issues'],
): void {
  failStream(
    state,
    ATLAS_CODES.runnerOutputInvalid,
    `a line of output does not match ${label}'s event shape (${kind}): ${issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')}`,
  )
}

/**
 * Parse one stdout line as JSON, recording a `malformed-line` warning when
 * it does not parse. Returns null for a blank line and for a failed parse;
 * the caller then yields nothing for that line and the stream continues.
 */
export function parseJsonLine(state: CliStreamState, line: string): unknown | null {
  const trimmed = line.trim()
  if (trimmed === '') return null
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    warnStream(state, 'malformed-line', `a line of output is not JSON: ${trimmed.slice(0, 200)}`)
    return null
  }
}

/** Counters in one CLI's own names, mapped onto the shared token usage shape. */
export function toTokenUsage(raw: {
  input?: number | undefined
  output?: number | undefined
  reasoning?: number | undefined
  cacheRead?: number | undefined
  cacheWrite?: number | undefined
  cost?: number | undefined
}): TokenUsage {
  const input = raw.input ?? 0
  const output = raw.output ?? 0
  const reasoning = raw.reasoning ?? 0
  return tokenUsageSchema.parse({
    input,
    output,
    reasoning,
    cacheRead: raw.cacheRead ?? 0,
    cacheWrite: raw.cacheWrite ?? 0,
    total: input + output + reasoning,
    ...(raw.cost === undefined ? {} : { cost: raw.cost }),
  })
}

/**
 * Resolve a CLI on PATH. On Windows an npm install ships an extensionless
 * shell shim beside the .cmd and .ps1 ones, and Windows can only spawn a
 * file with an executable extension. The search is directory-major, as
 * Windows' own is: the first PATH directory holding any executable form
 * wins, preferring .exe, .cmd, .bat then .com within it. (An
 * extension-major search would let a real install later on PATH shadow a
 * stub placed first.)
 */
export function resolveCliExecutable(executable: string, env: NodeJS.ProcessEnv): string | null {
  const path = env.PATH
  if (process.platform === 'win32' && path !== undefined) {
    for (const dir of path.split(delimiter)) {
      if (dir === '') continue
      for (const ext of ['.exe', '.cmd', '.bat', '.com']) {
        const found = resolveExecutable(`${executable}${ext}`, { path: dir, pathext: '' })
        if (found !== null) return found
      }
    }
    return null
  }
  return resolveExecutable(executable, { path, pathext: env.PATHEXT })
}

/** One adapter's whole contract with its CLI: flags in, events out. */
export interface CliRunnerSpec {
  /** The runner name, as detection and runs records name it. */
  name: string
  /** The CLI's display name for human error messages. */
  display: string
  /** The executable looked for on PATH. */
  executable: string
  /**
   * The environment the CLI runs with, on top of the inherited allowlist.
   * Receives the run options so an adapter can scope its permission config
   * to the mode and working directory (worktree porting, ticket #149).
   */
  environment?: ((base: NodeJS.ProcessEnv, options: RunnerOptions) => NodeJS.ProcessEnv) | undefined
  /** Build the command line and the stdin payload for one bundle. */
  prepare(bundle: RunnerBundle, options: RunnerOptions): CliInvocation
  /** Validate and translate one stdout line into a runner event. */
  parseLine: CliLineParser
}

export interface CliRunnerOptions {
  /** The environment to inherit from (default the process environment). */
  env?: NodeJS.ProcessEnv | undefined
}

/**
 * The process machinery every Runner adapter shares: resolve the CLI, spawn
 * it in the run folder with an allowlisted environment, stream its stdout
 * through the adapter's validated parser, and end with a result, an error,
 * or silence when cancelled. The bundle is never an argument: `prepare`
 * decides stdin or a file in the run folder, per the CLI's own documented
 * invocation.
 */
export class CliRunner implements Runner {
  readonly name: string
  private readonly spec: CliRunnerSpec
  private readonly baseEnv: NodeJS.ProcessEnv
  private current: { controller: AbortController; child?: ChildProcess } | undefined

  constructor(spec: CliRunnerSpec, options: CliRunnerOptions = {}) {
    this.spec = spec
    this.name = spec.name
    this.baseEnv = options.env ?? process.env
  }

  async detect(): Promise<boolean> {
    return resolveCliExecutable(this.spec.executable, this.baseEnv) !== null
  }

  /** Stops the CLI of the current run (cooperatively, keeping its output so far). */
  cancel(): void {
    this.current?.controller.abort()
  }

  async *run(bundle: RunnerBundle, options: RunnerOptions): AsyncGenerator<RunnerEvent> {
    const env =
      this.spec.environment === undefined
        ? swarmEnvironment(this.baseEnv)
        : this.spec.environment(this.baseEnv, options)
    const executable = resolveCliExecutable(this.spec.executable, this.baseEnv)
    if (executable === null) {
      yield {
        type: 'error',
        code: ATLAS_CODES.runnerMissing,
        message: `${this.spec.executable} was not found on PATH (PATHEXT included)`,
      }
      return
    }
    mkdirSync(options.cwd, { recursive: true })
    const invocation = this.spec.prepare(bundle, options)
    const tool = buildToolCommand(executable, this.spec.executable, invocation.args, env)
    if ('error' in tool) {
      yield tool.error
      return
    }
    const child = spawnCli(tool, this.spec.executable, options.cwd, env)
    if ('error' in child) {
      yield child.error
      return
    }
    yield* this.stream(child.process, invocation.input, options)
  }

  /** Forward one CLI's output as validated events until it ends. */
  private async *stream(
    child: ChildProcess,
    input: string,
    options: RunnerOptions,
  ): AsyncGenerator<RunnerEvent> {
    const session = beginSession(child, options)
    this.current = { controller: session.controller, child }
    try {
      yield { type: 'started', runner: this.name }
      session.send(input)
      const state = createStreamState()
      if (child.stdout !== null) {
        for await (const line of createInterface({ input: child.stdout })) {
          const warningsBefore = state.warnings.length
          const event = this.spec.parseLine(state, line)
          if (event !== null) yield event
          for (const warning of state.warnings.slice(warningsBefore)) {
            yield { type: 'warning', name: warning.name, message: warning.message }
          }
        }
      }
      const ending = endingEvent(this.spec.display, state, await session.closed, session)
      if (ending !== null) yield ending
    } finally {
      session.finish()
      this.current = undefined
    }
  }
}

/** Build the command line, or the error event that refuses it. */
function buildToolCommand(
  executable: string,
  toolName: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ToolCommand | { error: RunnerEvent } {
  // The shared helper builds the command line: /v:off, quoted values, and a
  // refusal of anything cmd.exe would reinterpret.
  try {
    return toolCommand(executable, args, { tool: toolName, env })
  } catch (error) {
    if (error instanceof AtlasError) {
      return {
        error: {
          type: 'error',
          code: error.code,
          message: `${error.message}${error.why === undefined ? '' : `: ${error.why}`}`,
        },
      }
    }
    throw error
  }
}

function spawnCli(
  tool: ToolCommand,
  executable: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { process: ChildProcess } | { error: RunnerEvent } {
  try {
    return {
      process: spawn(tool.command, tool.args, {
        cwd,
        env,
        windowsVerbatimArguments: tool.viaCmd,
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    }
  } catch (error) {
    return {
      error: {
        type: 'error',
        code: ATLAS_CODES.runnerFailed,
        message: `${executable} could not start: ${error instanceof Error ? error.message : String(error)}`,
      },
    }
  }
}

const STDERR_LIMIT = 8 * 1024

function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid !== undefined) {
    // Windows does not deliver SIGTERM to a console child, and the CLI may have
    // spawned helpers: terminate the whole tree.
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  child.kill('SIGTERM')
}

/** One CLI process: its cancel and timeout controls, stderr, exit and stdin. */
interface Session {
  controller: AbortController
  closed: Promise<number | null>
  timeoutMs: number
  cancelled(): boolean
  timedOut(): boolean
  stderr(): string
  send(input: string): void
  finish(): void
}

function beginSession(child: ChildProcess, options: RunnerOptions): Session {
  const controller = new AbortController()
  const timeoutMs = options.timeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS
  let cancelled = false
  let timedOut = false
  const stop = (): void => killTree(child)
  const onAbort = (): void => {
    cancelled = true
    stop()
  }
  controller.signal.addEventListener('abort', onAbort)
  options.signal?.addEventListener('abort', onAbort)
  const timer = setTimeout(() => {
    timedOut = true
    stop()
  }, timeoutMs)
  timer.unref()

  let stderr = ''
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    if (stderr.length < STDERR_LIMIT) stderr += chunk
  })
  const closed = new Promise<number | null>((resolve) => {
    child.on('error', () => resolve(null))
    child.on('close', (code) => resolve(code))
  })
  return {
    controller,
    closed,
    timeoutMs,
    cancelled: () => cancelled,
    timedOut: () => timedOut,
    stderr: () => stderr,
    send: (input) => {
      child.stdin?.on('error', () => {})
      child.stdin?.end(input, 'utf8')
    },
    finish: () => {
      clearTimeout(timer)
      controller.signal.removeEventListener('abort', onAbort)
      options.signal?.removeEventListener('abort', onAbort)
    },
  }
}

/** The last event of a run: a result, an error, or nothing when it was cancelled. */
function endingEvent(
  display: string,
  state: CliStreamState,
  exitCode: number | null,
  session: Session,
): RunnerEvent | null {
  if (session.cancelled()) return null
  if (session.timedOut()) {
    return {
      type: 'error',
      code: ATLAS_CODES.runnerTimeout,
      message: `${display} did not finish within ${session.timeoutMs} ms`,
    }
  }
  if (state.failure !== null) {
    return { type: 'error', code: state.failure.code, message: state.failure.message }
  }
  if (
    state.warningCount > 0 &&
    state.resultText === undefined &&
    state.text === '' &&
    state.usage === undefined
  ) {
    return {
      type: 'error',
      code: ATLAS_CODES.runnerOutputInvalid,
      message: `${display} produced ${state.warningCount} malformed line(s) and no validated result: ${state.warnings[0]?.message ?? 'malformed output'}`,
    }
  }
  if (exitCode !== 0) {
    const detail = session.stderr().trim()
    return {
      type: 'error',
      code: ATLAS_CODES.runnerFailed,
      message: `${display} exited with code ${exitCode ?? 'unknown'}${detail === '' ? '' : `: ${detail.slice(0, 2000)}`}`,
    }
  }
  return {
    type: 'result',
    text: state.resultText ?? state.text,
    ...(state.usage === undefined ? {} : { tokens: state.usage }),
  }
}
