import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { resolveExecutable } from '../core/exec/exec.ts'

/**
 * The detection order, fixed by the spec: OpenCode, Hermes, pi, Codex and
 * Claude Code. `adapter` says whether this ticket implements the adapter;
 * issue #13 adds the rest.
 */
export const RUNNER_ORDER = [
  { name: 'opencode', executable: 'opencode', adapter: true },
  { name: 'hermes', executable: 'hermes', adapter: false },
  { name: 'pi', executable: 'pi', adapter: false },
  { name: 'codex', executable: 'codex', adapter: false },
  { name: 'claude', executable: 'claude', adapter: false },
] as const

export type RunnerName = (typeof RUNNER_ORDER)[number]['name']

export interface DetectOptions {
  env?: NodeJS.ProcessEnv | undefined
}

export interface RunnerEntry {
  name: RunnerName
  executable: string
  adapter: boolean
}

/** The entry for a runner name, or null when the name is not a known runner. */
export function runnerEntry(name: string): RunnerEntry | null {
  return RUNNER_ORDER.find((entry) => entry.name === name) ?? null
}

/** The first runner CLI available on PATH, in the fixed order; null when none is. */
export function detectRunner(options: DetectOptions = {}): RunnerName | null {
  const env = options.env ?? process.env
  for (const entry of RUNNER_ORDER) {
    const found = resolveExecutable(entry.executable, {
      path: env.PATH,
      pathext: env.PATHEXT,
    })
    if (found !== null) return entry.name
  }
  return null
}

export interface SelectRunnerOptions extends DetectOptions {
  /** `--runner`: wins over detection. */
  override?: string | undefined
}

function isAvailable(entry: RunnerEntry, env: NodeJS.ProcessEnv): boolean {
  return resolveExecutable(entry.executable, { path: env.PATH, pathext: env.PATHEXT }) !== null
}

function noAdapter(entry: RunnerEntry): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.runnerNoAdapter,
    message: `The ${entry.name} CLI has no adapter yet`,
    why: `${entry.name} was found, but only the OpenCode adapter exists in this build; the ${entry.name} adapter arrives with issue #13`,
    fix: 'Choose OpenCode for now with --runner opencode',
  })
}

/** The coded error for a runner whose adapter this build does not have. */
export function noAdapterError(name: string): AtlasError {
  const entry = runnerEntry(name)
  if (entry === null) {
    return new AtlasError({
      code: ATLAS_CODES.runnerUnknown,
      message: `Unknown runner "${name}"`,
      why: `Known runners: ${RUNNER_ORDER.map((candidate) => candidate.name).join(', ')}`,
      fix: 'Pass --runner with one of the known names',
    })
  }
  return noAdapter(entry)
}

/**
 * The runner a run will use: the override when given, else the first detected
 * CLI. Unknown names, CLIs that are not installed and CLIs without an adapter
 * are coded errors that name the runner.
 */
export function selectRunner(options: SelectRunnerOptions = {}): RunnerEntry {
  const env = options.env ?? process.env
  if (options.override !== undefined) {
    const entry = runnerEntry(options.override)
    if (entry === null) {
      throw new AtlasError({
        code: ATLAS_CODES.runnerUnknown,
        message: `Unknown runner "${options.override}"`,
        why: `Known runners: ${RUNNER_ORDER.map((candidate) => candidate.name).join(', ')}`,
        fix: 'Pass --runner with one of the known names',
      })
    }
    if (!isAvailable(entry, env)) {
      throw new AtlasError({
        code: ATLAS_CODES.runnerUnavailable,
        message: `The ${entry.name} CLI is not installed`,
        why: `${entry.executable} was not found on PATH (PATHEXT included)`,
        fix: `Install ${entry.name}, or pick an installed runner with --runner <name>`,
      })
    }
    if (!entry.adapter) throw noAdapter(entry)
    return entry
  }
  const detected = detectRunner({ env })
  if (detected === null) {
    throw new AtlasError({
      code: ATLAS_CODES.runnerMissing,
      message: 'No coding-agent CLI was found',
      why: `Looked for ${RUNNER_ORDER.map((entry) => entry.executable).join(', ')} on PATH, in that order`,
      fix: 'Install OpenCode (https://opencode.ai), then run again',
    })
  }
  const entry = runnerEntry(detected)
  if (entry === null) throw new Error(`detected runner ${detected} is not in the order`)
  if (!entry.adapter) throw noAdapter(entry)
  return entry
}
