import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { addTokenUsage, type TokenUsage, tokenUsageSchema } from '../core/events/log.ts'
import { resolveExecutable, type ToolCommand, toolCommand } from '../core/exec/exec.ts'
import { swarmEnvironment } from './env.ts'
import {
  DEFAULT_RUNNER_TIMEOUT_MS,
  type Runner,
  type RunnerBundle,
  type RunnerEvent,
  type RunnerOptions,
} from './runner.ts'

export const OPENCODE_EXECUTABLE = 'opencode'

/**
 * Bundles up to this size go on standard input; larger ones go to a file in
 * the run folder and are attached with --file. The threshold sits under the
 * 32,767-character Windows command-line limit, which bounds how much a future
 * adapter could ever pass as an argument, and keeps the piped input small.
 */
export const BUNDLE_STDIN_LIMIT_BYTES = 24 * 1024

/** Sent on stdin when the bundle travels as a file, so the CLI has a message. */
export const FILE_TRANSPORT_MESSAGE = 'Read the attached bundle and follow its instructions.'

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

/** Variables the adapter itself sets, on top of the inherited allowlist. */
export function openCodeEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...swarmEnvironment(base),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      permissions: OPENCODE_PERMISSIONS_DENIED,
    }),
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

function toUsage(raw: z.infer<typeof tokensSchema>, cost?: number): TokenUsage {
  const input = raw.input ?? 0
  const output = raw.output ?? 0
  const reasoning = raw.reasoning ?? 0
  return tokenUsageSchema.parse({
    input,
    output,
    reasoning,
    cacheRead: raw.cache?.read ?? 0,
    cacheWrite: raw.cache?.write ?? 0,
    total: input + output + reasoning,
    ...(cost === undefined ? {} : { cost }),
  })
}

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

export interface OpenCodeRunnerOptions {
  /** The environment to inherit from (default the process environment). */
  env?: NodeJS.ProcessEnv | undefined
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
 * The bundle is never an argument. Below the threshold it is piped on stdin,
 * which `opencode run` reads when stdin is not a terminal and no message
 * argument is given; above it, the bundle is written to the run folder and
 * attached with --file while a fixed short message travels on stdin.
 *
 * Output is untrusted: every stdout line must parse as openCodeEventSchema,
 * or the run ends in an error event. A non-zero exit is an error, and so is a
 * timeout. A crash or a timeout and a schema failure are treated the same by
 * the caller: the slice is retried once and then marked failed with its reason.
 */
export class OpenCodeRunner implements Runner {
  readonly name = 'opencode'
  private readonly baseEnv: NodeJS.ProcessEnv
  private current: { controller: AbortController; child?: ChildProcess } | undefined

  constructor(options: OpenCodeRunnerOptions = {}) {
    this.baseEnv = options.env ?? process.env
  }

  async detect(): Promise<boolean> {
    return this.resolveCli() !== null
  }

  /** Stops the CLI of the current run (cooperatively, keeping its output so far). */
  cancel(): void {
    this.current?.controller.abort()
  }

  private resolveCli(): string | null {
    const path = this.baseEnv.PATH
    if (process.platform === 'win32') {
      // npm installs an extensionless shell shim beside the .cmd and .ps1 ones,
      // and Windows can only spawn a file with an executable extension: prefer
      // those before the generic resolution below.
      for (const ext of ['.exe', '.cmd', '.bat', '.com']) {
        const found = resolveExecutable(`${OPENCODE_EXECUTABLE}${ext}`, { path, pathext: '' })
        if (found !== null) return found
      }
    }
    return resolveExecutable(OPENCODE_EXECUTABLE, {
      path,
      pathext: this.baseEnv.PATHEXT,
    })
  }

  async *run(bundle: RunnerBundle, options: RunnerOptions): AsyncGenerator<RunnerEvent> {
    const env = openCodeEnvironment(this.baseEnv)
    const executable = this.resolveCli()
    if (executable === null) {
      yield {
        type: 'error',
        code: ATLAS_CODES.runnerMissing,
        message: `${OPENCODE_EXECUTABLE} was not found on PATH (PATHEXT included)`,
      }
      return
    }
    mkdirSync(options.cwd, { recursive: true })

    const args = ['run', '--format', 'json']
    const bundleBytes = Buffer.byteLength(bundle.content, 'utf8')
    const byFile = bundleBytes > BUNDLE_STDIN_LIMIT_BYTES
    if (byFile) {
      writeFileSync(join(options.cwd, bundle.fileName), bundle.content, 'utf8')
      args.push('--file', bundle.fileName)
    }
    if (options.model !== undefined) args.push('--model', options.model)

    // The shared helper builds the command line: /v:off, quoted values, and a
    // refusal of anything cmd.exe would reinterpret.
    let tool: ToolCommand
    try {
      tool = toolCommand(executable, args, { tool: OPENCODE_EXECUTABLE, env })
    } catch (error) {
      if (error instanceof AtlasError) {
        yield {
          type: 'error',
          code: error.code,
          message: `${error.message}${error.why === undefined ? '' : `: ${error.why}`}`,
        }
        return
      }
      throw error
    }

    let child: ChildProcess
    try {
      child = spawn(tool.command, tool.args, {
        cwd: options.cwd,
        env,
        windowsVerbatimArguments: tool.viaCmd,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      yield {
        type: 'error',
        code: ATLAS_CODES.runnerFailed,
        message: `${OPENCODE_EXECUTABLE} could not start: ${error instanceof Error ? error.message : String(error)}`,
      }
      return
    }

    const controller = new AbortController()
    this.current = { controller, child }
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
    }, options.timeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS)
    timer.unref()

    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < STDERR_LIMIT) stderr += chunk
    })

    const input = byFile ? FILE_TRANSPORT_MESSAGE : bundle.content
    child.stdin?.on('error', () => {})
    child.stdin?.end(input, 'utf8')

    yield { type: 'started', runner: this.name }

    const closed = new Promise<number | null>((resolve) => {
      child.on('error', () => resolve(null))
      child.on('close', (code) => resolve(code))
    })

    let text = ''
    let usage: TokenUsage | undefined
    let failure: { code: string; message: string } | null = null
    const fail = (code: string, message: string): void => {
      failure ??= { code, message }
    }

    if (child.stdout !== null) {
      const lines = createInterface({ input: child.stdout })
      for await (const line of lines) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        let parsed: unknown
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          fail('invalid_event', `a line of output is not JSON: ${trimmed.slice(0, 200)}`)
          continue
        }
        const envelope = openCodeEnvelopeSchema.safeParse(parsed)
        if (!envelope.success) {
          fail(
            ATLAS_CODES.runnerOutputInvalid,
            `a line of output is not an OpenCode event: ${trimmed.slice(0, 200)}`,
          )
          continue
        }
        const kind = envelope.data.type
        const failShape = (issues: z.ZodError['issues']): void => {
          fail(
            ATLAS_CODES.runnerOutputInvalid,
            `a line of output does not match OpenCode's event shape (${kind}): ${issues
              .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
              .join('; ')}`,
          )
        }
        if (kind === 'text') {
          const result = textLineSchema.safeParse(parsed)
          if (!result.success) {
            failShape(result.error.issues)
            continue
          }
          text += result.data.part.text
          yield { type: 'message', text: result.data.part.text }
        } else if (kind === 'step_finish') {
          const result = stepFinishLineSchema.safeParse(parsed)
          if (!result.success) {
            failShape(result.error.issues)
            continue
          }
          if (result.data.part.tokens !== undefined) {
            const step = toUsage(result.data.part.tokens, result.data.part.cost)
            usage = usage === undefined ? step : addTokenUsage(usage, step)
            yield { type: 'usage', tokens: step }
          }
        } else if (kind === 'error') {
          const result = errorLineSchema.safeParse(parsed)
          if (!result.success) {
            failShape(result.error.issues)
            continue
          }
          fail(
            ATLAS_CODES.runnerFailed,
            result.data.error?.message ??
              result.data.part?.error?.message ??
              'OpenCode reported an error',
          )
        }
      }
    }

    const exitCode = await closed
    clearTimeout(timer)
    controller.signal.removeEventListener('abort', onAbort)
    options.signal?.removeEventListener('abort', onAbort)
    this.current = undefined

    if (cancelled) return
    if (timedOut) {
      yield {
        type: 'error',
        code: ATLAS_CODES.runnerTimeout,
        message: `OpenCode did not finish within ${options.timeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS} ms`,
      }
      return
    }
    // The closure writes `failure`, which TS's flow analysis cannot see.
    const recorded = failure as { code: string; message: string } | null
    if (recorded !== null) {
      yield { type: 'error', code: recorded.code, message: recorded.message }
      return
    }
    if (exitCode !== 0) {
      const detail = stderr.trim()
      yield {
        type: 'error',
        code: ATLAS_CODES.runnerFailed,
        message: `OpenCode exited with code ${exitCode ?? 'unknown'}${detail === '' ? '' : `: ${detail.slice(0, 2000)}`}`,
      }
      return
    }
    yield { type: 'result', text, ...(usage === undefined ? {} : { tokens: usage }) }
  }
}
