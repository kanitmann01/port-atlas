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
  /** `--runner`: wins over the preference and detection. */
  override?: string | undefined
  /** The workspace's preferred runner from atlas.config.json. */
  preferred?: string | undefined
}

/** What a run would use, and why; `name` is null when nothing would be used. */
export interface RunnerChoice {
  name: string | null
  source: 'override' | 'preferred' | 'detected' | null
  installed: boolean
  adapter: boolean
}

function isAvailable(entry: RunnerEntry, env: NodeJS.ProcessEnv): boolean {
  return resolveExecutable(entry.executable, { path: env.PATH, pathext: env.PATHEXT }) !== null
}

/**
 * The runner a run would use, without failing: the override, else the
 * workspace preference, else the first detected CLI.
 */
export function chooseRunner(options: SelectRunnerOptions = {}): RunnerChoice {
  const env = options.env ?? process.env
  const describe = (name: string, source: 'override' | 'preferred' | 'detected'): RunnerChoice => {
    const entry = runnerEntry(name)
    return {
      name,
      source,
      installed: entry !== null && isAvailable(entry, env),
      adapter: entry?.adapter ?? false,
    }
  }
  if (options.override !== undefined) return describe(options.override, 'override')
  if (options.preferred !== undefined) return describe(options.preferred, 'preferred')
  const detected = detectRunner({ env })
  if (detected === null) return { name: null, source: null, installed: false, adapter: false }
  return describe(detected, 'detected')
}

/** One line for the preflight, e.g. `opencode (detected)` or `not detected`. */
export function describeRunner(choice: RunnerChoice): string {
  if (choice.name === null) return 'not detected'
  const tags = [
    choice.source === 'override'
      ? '--runner'
      : choice.source === 'preferred'
        ? 'preferred'
        : 'detected',
  ]
  if (!choice.installed) tags.push('not installed')
  else if (!choice.adapter) tags.push('no adapter yet')
  return `${choice.name} (${tags.join(', ')})`
}

function noAdapter(entry: RunnerEntry): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.runnerNoAdapter,
    message: `The ${entry.name} CLI has no adapter yet`,
    why: `${entry.name} was found, but only the OpenCode adapter exists in this build; the ${entry.name} adapter arrives with issue #13`,
    fix: 'Choose OpenCode for now with --runner opencode',
    preserved: 'nothing was changed: the run did not start',
  })
}

function preferredNoAdapter(entry: RunnerEntry): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.runnerNoAdapter,
    message: `The workspace's preferred runner ${entry.name} has no adapter yet`,
    why: `atlas.config.json prefers ${entry.name}, but only the OpenCode adapter exists in this build; the ${entry.name} adapter arrives with issue #13`,
    fix: 'Pass --runner opencode to override the preference, or change the runner in atlas.config.json',
    preserved: 'nothing was changed: the run did not start',
  })
}

function preferredUnavailable(entry: RunnerEntry): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.runnerUnavailable,
    message: `The workspace's preferred runner ${entry.name} is not installed`,
    why: `${entry.executable} was not found on PATH (PATHEXT included), and atlas.config.json prefers it`,
    fix: 'Pass --runner opencode to override the preference, or change the runner in atlas.config.json',
    preserved: 'nothing was changed: the run did not start',
  })
}

/** The coded error for a runner name that is not in the fixed order. */
export function unknownRunnerError(name: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.runnerUnknown,
    message: `Unknown runner "${name}"`,
    why: `Known runners: ${RUNNER_ORDER.map((candidate) => candidate.name).join(', ')}`,
    fix: 'Pass --runner with one of the known names',
    preserved: 'nothing was changed: the run did not start',
  })
}

/** The coded error for a runner whose adapter this build does not have. */
export function noAdapterError(name: string): AtlasError {
  const entry = runnerEntry(name)
  return entry === null ? unknownRunnerError(name) : noAdapter(entry)
}

/**
 * The runner a run will use: the override, else the workspace preference,
 * else the first detected CLI. Unknown names, CLIs that are not installed and
 * CLIs without an adapter are coded errors that name the runner; a preference
 * never falls through to detection silently.
 */
export function selectRunner(options: SelectRunnerOptions = {}): RunnerEntry {
  const env = options.env ?? process.env
  const choice = chooseRunner(options)
  if (choice.source === 'override' || choice.source === 'preferred') {
    const entry = runnerEntry(choice.name ?? '')
    if (entry === null) throw unknownRunnerError(choice.name ?? '')
    if (choice.source === 'preferred') {
      if (!isAvailable(entry, env)) throw preferredUnavailable(entry)
      if (!entry.adapter) throw preferredNoAdapter(entry)
      return entry
    }
    if (!isAvailable(entry, env)) {
      throw new AtlasError({
        code: ATLAS_CODES.runnerUnavailable,
        message: `The ${entry.name} CLI is not installed`,
        why: `${entry.executable} was not found on PATH (PATHEXT included)`,
        fix: `Install ${entry.name}, or pick an installed runner with --runner <name>`,
        preserved: 'nothing was changed: the run did not start',
      })
    }
    if (!entry.adapter) throw noAdapter(entry)
    return entry
  }
  if (choice.source === 'detected') {
    const entry = runnerEntry(choice.name ?? '')
    if (entry === null) throw new Error(`detected runner ${choice.name} is not in the order`)
    if (!entry.adapter) throw noAdapter(entry)
    return entry
  }
  throw new AtlasError({
    code: ATLAS_CODES.runnerMissing,
    message: 'No coding-agent CLI was found',
    why: `Looked for ${RUNNER_ORDER.map((entry) => entry.executable).join(', ')} on PATH, in that order`,
    fix: 'Install OpenCode (https://opencode.ai), then run again',
    preserved: 'nothing was changed: the run did not start',
  })
}
