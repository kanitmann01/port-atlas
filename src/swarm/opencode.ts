import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { addTokenUsage } from '../core/events/log.ts'
import { toolCommand } from '../core/exec/exec.ts'
import {
  BUNDLE_STDIN_LIMIT_BYTES,
  CliRunner,
  type CliRunnerOptions,
  type CliStreamState,
  FILE_TRANSPORT_MESSAGE,
  failShape,
  failStream,
  parseJsonLine,
  resolveCliExecutable,
  toTokenUsage,
  warnShape,
  warnStream,
} from './cli-runner.ts'
import { swarmEnvironment } from './env.ts'
import type { Runner, RunnerBundle, RunnerEvent, RunnerOptions } from './runner.ts'

export const OPENCODE_EXECUTABLE = 'opencode'

export { BUNDLE_STDIN_LIMIT_BYTES, FILE_TRANSPORT_MESSAGE }

/** One v2 permission rule in the `OPENCODE_CONFIG_CONTENT` payload. */
export interface OpenCodePermissionRule {
  action: string
  resource: string
  effect: string
}

/**
 * The read-only deny payload, retained unchanged (ticket #166 decision).
 * Honesty record (live smoke, 2026-12-13, opencode v2.5.1 on this machine):
 * env permission config did NOT confine the CLI in either format tried:
 * a worktree attempt created the inside file, an outside escape file, and a
 * shell-created file all succeeded. Research for ticket #166 later showed
 * the delivery, not the shape, was at fault: plain `opencode run` attaches
 * to an already-running shared background service started without that env,
 * so the rules never reached the agent. Read-only mode deliberately keeps
 * its current posture rather than gaining `--standalone` plus the worktree
 * deny rules: swarm tasks inspect pinned exports and bundle-referenced
 * files outside the run folder through read tools, and an
 * `external_directory` deny would block those reads. The payload is kept
 * for whatever partial effect the CLI gives it (project config discovery
 * stays off), read-only mode relies on the run-folder working directory
 * and the bundle instruction, and it is not presented as a verified
 * control.
 */
export const OPENCODE_PERMISSIONS_DENIED = [
  { action: 'edit', resource: '*', effect: 'deny' },
  { action: 'shell', resource: '*', effect: 'deny' },
] as const

/**
 * The worktree confinement payload (ticket #166, proven recipe B plus the
 * edit deny the diagnostics added): deny every external directory (any
 * path outside the git project, which `external_directory` is scoped to,
 * not the cwd), deny the shell tool entirely (there is no path-based
 * shell confinement; shell resources are raw command text), and deny
 * edits whose resource starts with `../` (absolute outside paths
 * canonicalize to `../...` for edit matching, so this covers the case
 * where the outside target still sits inside an ancestor git project and
 * `external_directory` never fires). The agent writes only through the
 * write and edit tools inside the worktree; Atlas captures the diff and
 * the service, not the agent, runs tests (prove) and commits (promote).
 * Residual risk: with the shell off the agent cannot create symlinks, so
 * the remaining vector is a pre-existing tracked symlink in the target
 * tree pointing outside; writes through such a link resolve inside by
 * path and are not backstopped by these rules. The porting preflight
 * (ticket #175, `src/core/porting/run-port.ts`) refuses tracked links
 * that resolve outside the worktree before anything spawns; untracked
 * pre-existing links are not covered there.
 */
export const OPENCODE_WORKTREE_PERMISSIONS: readonly OpenCodePermissionRule[] = [
  { action: 'external_directory', resource: '*', effect: 'deny' },
  { action: 'shell', resource: '*', effect: 'deny' },
  { action: 'edit', resource: '../**', effect: 'deny' },
]

const permissionRuleSchema = z.object({
  action: z.string().min(1),
  resource: z.string().min(1),
  effect: z.string().min(1),
})
const configContentSchema = z.object({
  permissions: z.array(permissionRuleSchema).min(1),
})

/** Why worktree mode is refused when the CLI offers no `--standalone`. */
export const OPENCODE_STANDALONE_UNSUPPORTED =
  'opencode cannot run in worktree mode: this CLI does not support --standalone, so the confinement env config would not reach a private server'

/**
 * Serialize a confinement payload and prove it round-trips as valid JSON
 * with the expected shape. OpenCode silently drops a malformed
 * `OPENCODE_CONFIG_CONTENT` document and falls back to its default agent,
 * so a payload that cannot be built must refuse loudly before anything is
 * spawned, never launch unconfined.
 */
export function buildOpenCodeConfigContent(permissions: readonly OpenCodePermissionRule[]): string {
  const text = JSON.stringify({ permissions })
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new AtlasError({
      code: ATLAS_CODES.runnerModeUnsupported,
      message:
        'opencode worktree confinement payload is not valid JSON, so worktree mode is refused',
      why: 'OpenCode silently drops a malformed config document and would run unconfined',
      preserved: 'nothing was spawned',
    })
  }
  const result = configContentSchema.safeParse(parsed)
  if (!result.success || result.data.permissions.length !== permissions.length) {
    throw new AtlasError({
      code: ATLAS_CODES.runnerModeUnsupported,
      message:
        'opencode worktree confinement payload does not match the expected permission shape, so worktree mode is refused',
      why: 'OpenCode silently drops a malformed config document and would run unconfined',
      preserved: 'nothing was spawned',
    })
  }
  return text
}

/**
 * Build the worktree confinement payload with semantic enforcement: the
 * rules must match `OPENCODE_WORKTREE_PERMISSIONS` exactly (same actions,
 * resources and effects, in order). Shape validation alone would pass an
 * `allow` rule; exact match refuses it coded before anything is spawned.
 */
export function buildWorktreeConfinementContent(
  permissions: readonly OpenCodePermissionRule[],
): string {
  const exact =
    permissions.length === OPENCODE_WORKTREE_PERMISSIONS.length &&
    permissions.every((rule, index) => {
      const expected = OPENCODE_WORKTREE_PERMISSIONS[index]
      return (
        expected !== undefined &&
        rule.action === expected.action &&
        rule.resource === expected.resource &&
        rule.effect === expected.effect
      )
    })
  if (!exact) {
    throw new AtlasError({
      code: ATLAS_CODES.runnerModeUnsupported,
      message:
        'opencode worktree confinement payload does not exactly match the required deny rules, so worktree mode is refused',
      why: 'a payload that allows any denied action, resource or effect would run unconfined',
      preserved: 'nothing was spawned',
    })
  }
  return buildOpenCodeConfigContent(permissions)
}

/** Does this `opencode run --help` text offer the `--standalone` flag? */
export function hasStandaloneSupport(helpText: string): boolean {
  return helpText.includes('--standalone')
}

/**
 * Probe a resolved OpenCode executable for `--standalone` support by
 * reading its run help (exit status must be 0). Any failure to run or
 * read the help counts as unsupported: without a private server the
 * confinement env would be delivered to a shared service started without
 * it. Callers pass the allowlisted `swarmEnvironment`, never raw parent
 * env.
 */
export function probeStandaloneSupport(executable: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const tool = toolCommand(executable, ['run', '--help'], {
      tool: OPENCODE_EXECUTABLE,
      env,
    })
    const result = spawnSync(tool.command, tool.args, {
      encoding: 'utf8',
      env,
      timeout: 15_000,
      windowsVerbatimArguments: tool.viaCmd,
    })
    if (result.error !== undefined || result.status !== 0) return false
    return hasStandaloneSupport(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)
  } catch {
    return false
  }
}

/**
 * Parent config locations stripped from worktree-mode spawns (ticket
 * #175): a user-global OpenCode config file or config folder could widen
 * permissions past the validated worktree payload, and its precedence
 * against `OPENCODE_CONFIG_CONTENT` is unproven, so neither variable may
 * reach a confined run. Read-only mode keeps both (unchanged `env.ts`
 * allowlist behaviour). The adapter-set `OPENCODE_CONFIG_CONTENT` below
 * is unaffected.
 */
const WORKTREE_STRIPPED_CONFIG_VARS = ['opencode_config', 'opencode_config_dir'] as const

/** Drop the stripped config variables (any spelling) from an environment. */
export function stripWorktreeConfigVars(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const stripped: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env)) {
    if (!(WORKTREE_STRIPPED_CONFIG_VARS as readonly string[]).includes(name.toLowerCase())) {
      stripped[name] = value
    }
  }
  return stripped
}

/**
 * Variables the adapter itself sets, on top of the inherited allowlist.
 * Worktree mode sends the confinement payload; read-only mode sends the
 * retained deny payload unchanged (see its honesty record above).
 * `OPENCODE_CONFIG_CONTENT` is set here, never inherited: it is absent
 * from the allowlist in `env.ts`, so a parent value cannot leak through.
 * Worktree mode also strips the parent `OPENCODE_CONFIG` and
 * `OPENCODE_CONFIG_DIR` (see `WORKTREE_STRIPPED_CONFIG_VARS`).
 */
export function openCodeEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  options?: RunnerOptions,
  worktreePermissions: readonly OpenCodePermissionRule[] = OPENCODE_WORKTREE_PERMISSIONS,
): NodeJS.ProcessEnv {
  const inherited =
    options?.mode === 'worktree'
      ? stripWorktreeConfigVars(swarmEnvironment(base))
      : swarmEnvironment(base)
  return {
    ...inherited,
    OPENCODE_CONFIG_CONTENT:
      options?.mode === 'worktree'
        ? buildWorktreeConfinementContent(worktreePermissions)
        : buildOpenCodeConfigContent(OPENCODE_PERMISSIONS_DENIED),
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

export interface OpenCodeRunnerOptions extends CliRunnerOptions {
  /**
   * Worktree confinement rules; defaults to `OPENCODE_WORKTREE_PERMISSIONS`.
   * Exists so tests can prove the tampered-payload refusal path; the
   * production caller (`createRunner`) never sets it.
   */
  worktreePermissions?: readonly OpenCodePermissionRule[] | undefined
}

/**
 * The OpenCode adapter, the first in the detection order.
 *
 * Flags, from `opencode run --help` (OpenCode v2.5.1 on this machine):
 * - `run`: the non-interactive subcommand.
 * - `--format json`: JSON lines on stdout (choices: default, json).
 * - `--file <path>`: "File to attach to the message", used above
 *   BUNDLE_STDIN_LIMIT_BYTES with a path relative to the run folder.
 * - `--model <provider/model#variant>`: only when a model is configured.
 * - `--standalone`: worktree mode only; run against a private server
 *   started with this process's env, so the confinement payload in
 *   `OPENCODE_CONFIG_CONTENT` actually reaches the agent (plain `run`
 *   attaches to a shared background service started without that env).
 *
 * Mode (tickets #149 and #166): read-only (default) runs in the run
 * folder with the deny payload above (not a verified control, see its
 * honesty record). Worktree mode spawns with `--standalone` and the
 * three-rule deny payload, after validating the payload JSON and probing
 * that the CLI supports `--standalone`; either failure refuses coded
 * before spawning, and there is no fallback spawn without both. The
 * shell tool is fully off in worktree mode (there is no path-based shell
 * confinement), so the agent writes through the write and edit tools
 * inside the worktree only; Atlas captures the diff, and the service
 * runs tests (prove) and commits (promote).
 *
 * The bundle is never an argument. Below the threshold it is piped on stdin,
 * which `opencode run` reads when stdin is not a terminal and no message
 * argument is given; above it, the bundle is written to the run folder and
 * attached with --file while a fixed short message travels on stdin.
 *
 * Output is untrusted: a line that is not JSON, not an OpenCode envelope,
 * or a known kind with a malformed payload (outside the error kind, whose
 * shape failure stays fatal) is recorded as a named warning event and the
 * stream continues (ticket #178); a stream ending with warnings and no
 * validated text/usage refuses coded, and a non-zero exit or timeout is an
 * error. The caller still validates the final text before trusting it.
 */
export class OpenCodeRunner implements Runner {
  readonly name = 'opencode'
  private readonly inner: CliRunner
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly worktreePermissions: readonly OpenCodePermissionRule[]
  private standaloneSupported: boolean | undefined

  constructor(options: OpenCodeRunnerOptions = {}) {
    this.baseEnv = options.env ?? process.env
    const worktreePermissions = options.worktreePermissions ?? OPENCODE_WORKTREE_PERMISSIONS
    this.worktreePermissions = worktreePermissions
    this.inner = new CliRunner(
      {
        name: 'opencode',
        display: 'OpenCode',
        executable: OPENCODE_EXECUTABLE,
        environment: (base, runOptions) =>
          openCodeEnvironment(base, runOptions, worktreePermissions),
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
    if (options.mode === 'worktree') {
      // No spawn without validated confinement: build the payload first
      // (a malformed payload would be silently dropped by the CLI), then
      // confirm `--standalone` support so the env reaches a private
      // server. A missing CLI falls through: the inner runner yields the
      // missing error without spawning.
      try {
        buildWorktreeConfinementContent(this.worktreePermissions)
      } catch (error) {
        yield {
          type: 'error',
          code: ATLAS_CODES.runnerModeUnsupported,
          message:
            error instanceof AtlasError
              ? error.message
              : 'opencode worktree confinement payload could not be built, so worktree mode is refused',
        }
        return
      }
      const executable = resolveCliExecutable(OPENCODE_EXECUTABLE, this.baseEnv)
      if (executable !== null) {
        this.standaloneSupported ??= probeStandaloneSupport(
          executable,
          stripWorktreeConfigVars(swarmEnvironment(this.baseEnv)),
        )
        if (!this.standaloneSupported) {
          yield {
            type: 'error',
            code: ATLAS_CODES.runnerModeUnsupported,
            message: OPENCODE_STANDALONE_UNSUPPORTED,
          }
          return
        }
      }
    }
    yield* this.inner.run(bundle, options)
  }
}

function prepareInvocation(bundle: RunnerBundle, options: RunnerOptions) {
  // Worktree mode always carries `--standalone` (recipe B, ticket #166):
  // the confinement env only reaches a private server started with it.
  const args =
    options.mode === 'worktree'
      ? ['run', '--standalone', '--format', 'json']
      : ['run', '--format', 'json']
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
    warnStream(
      state,
      'malformed-line',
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
    warnShape(state, 'OpenCode', 'text', result.error.issues)
    return null
  }
  state.text += result.data.part.text
  return { type: 'message', text: result.data.part.text }
}

function consumeStepFinish(state: CliStreamState, parsed: unknown): RunnerEvent | null {
  const result = stepFinishLineSchema.safeParse(parsed)
  if (!result.success) {
    warnShape(state, 'OpenCode', 'step_finish', result.error.issues)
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
