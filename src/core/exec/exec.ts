import { type ChildProcess, type ChildProcessByStdio, spawn, spawnSync } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { ATLAS_CODES, AtlasError } from '../errors.ts'

/** Thrown when a tool is not on the PATH; callers turn it into a fixable error. */
export class ExecutableNotFoundError extends Error {
  readonly executable: string

  constructor(executable: string) {
    super(`Executable not found on PATH: ${executable}`)
    this.name = 'ExecutableNotFoundError'
    this.executable = executable
  }
}

export interface ResolveOptions {
  path?: string | undefined
  pathext?: string | undefined
  platform?: NodeJS.Platform | undefined
}

function isFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

function isExecutable(candidate: string): boolean {
  if (!isFile(candidate)) return false
  try {
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Find an executable the way a shell would. On Windows every PATH entry is
 * tried with the name as given and then with each PATHEXT extension (.COM,
 * .EXE, .BAT, .CMD and the rest), so a `.cmd` stub and a real `.exe` tool are
 * found the same way. On POSIX a candidate must be a file with the execute bit.
 */
export function resolveExecutable(name: string, options: ResolveOptions = {}): string | null {
  const platform = options.platform ?? process.platform
  const pathValue = options.path ?? process.env.PATH ?? ''
  const separator = platform === 'win32' ? ';' : ':'
  const dirs = pathValue.split(separator).filter((dir) => dir !== '')
  const hasSeparator = name.includes('/') || name.includes('\\')

  if (platform === 'win32') {
    const pathext = options.pathext ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD'
    const extensions = pathext
      .split(';')
      .map((ext) => ext.trim())
      .filter((ext) => ext !== '')
    const candidates = (dir: string): string[] => {
      const base = hasSeparator ? name : join(dir, name)
      return [base, ...extensions.map((ext) => `${base}${ext}`)]
    }
    for (const dir of hasSeparator ? [''] : dirs) {
      for (const candidate of candidates(dir)) {
        if (isFile(candidate)) return candidate
      }
    }
    return null
  }

  for (const dir of hasSeparator ? [''] : dirs) {
    const candidate = hasSeparator ? name : join(dir, name)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

export interface RunOptions {
  cwd?: string | undefined
  env?: NodeJS.ProcessEnv | undefined
  /** Abort when stdout and stderr together exceed this many UTF-8 bytes. */
  maxOutputBytes?: number | undefined
  /** Abort when the tool runs longer than this, ending its whole tree. */
  timeoutMs?: number | undefined
  /** When aborted, the tool tree is stopped (like the timeout path) and the run rejects coded. */
  signal?: AbortSignal | undefined
}

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024
/** What both stop paths preserve: no output is kept from a stopped tool. */
const STOPPED_PRESERVED = 'nothing was written: the output was discarded when the tool was stopped'

/**
 * Quote one argument for a cmd.exe command line, following qntm.org/cmd:
 * backslashes before a quote and at the end of the value are doubled for the
 * target's own parser, then the value is quoted. Inside the quotes cmd.exe
 * treats &, ^, |, <, > and parentheses literally. Values cmd.exe would
 * reinterpret are refused before this runs (see cmdSafetyError).
 */
export function quoteForCmd(value: string): string {
  const escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
  return `"${escaped}"`
}

/**
 * The first character cmd.exe would reinterpret in an argument of a .cmd or
 * .bat tool, or null. It expands %NAME% even inside quotes, ends its quoting at
 * a double quote, and treats CR, LF and NUL specially, so such a value could
 * turn into another command or point somewhere else.
 */
export function unsafeCmdCharacter(value: string): string | null {
  return value.match(/["%\r\n\0]/)?.[0] ?? null
}

const CMD_CHARACTER_NAMES: Record<string, string> = {
  '"': 'a double quote',
  '%': 'a percent sign',
  '\r': 'a carriage return',
  '\n': 'a line feed',
  '\0': 'a null byte',
}

/** The refusal for a value cmd.exe would reinterpret, or null when it is safe. */
export function cmdSafetyError(tool: string, values: readonly string[]): AtlasError | null {
  for (const value of values) {
    const character = unsafeCmdCharacter(value)
    if (character === null) continue
    const label = CMD_CHARACTER_NAMES[character] ?? `the character ${JSON.stringify(character)}`
    return new AtlasError({
      code: ATLAS_CODES.toolArgument,
      message: `The tool ${tool} could not be run`,
      why:
        `The value "${value}" contains ${label}. .cmd tools run through cmd.exe, ` +
        'which expands %NAME% even inside quotes and ends its quoting at a double quote',
      fix: 'Rename the folder or file, or put a real executable on PATH',
      preserved: 'nothing was written',
    })
  }
  return null
}

export interface ToolCommand {
  command: string
  args: string[]
  /** True when args is a cmd.exe line: spawn with windowsVerbatimArguments. */
  viaCmd: boolean
}

/**
 * The command and argv for one tool invocation. A `.cmd` or `.bat` tool on
 * Windows runs through cmd.exe with delayed expansion off (`/v:off`), every
 * value quoted (see quoteForCmd), and values cmd.exe would reinterpret refused
 * with ATLAS_TOOL_ARGUMENT (see cmdSafetyError). Anything else runs directly.
 * One implementation, shared by every module that spawns a tool.
 */
export function toolCommand(
  executable: string,
  args: readonly string[],
  options: { tool?: string | undefined; env?: NodeJS.ProcessEnv | undefined } = {},
): ToolCommand {
  const env = options.env ?? process.env
  const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)
  if (!isCmdShim) return { command: executable, args: [...args], viaCmd: false }
  const unsafe = cmdSafetyError(options.tool ?? executable, [executable, ...args])
  if (unsafe !== null) throw unsafe
  return {
    command: env.ComSpec ?? 'cmd.exe',
    // /s /c strips the first and last quote of the line, so the whole line is
    // wrapped once more around the individually quoted executable and
    // arguments. /v:off keeps delayed expansion (!) off whatever the registry
    // says.
    args: ['/d', '/v:off', '/s', '/c', `"${[executable, ...args].map(quoteForCmd).join(' ')}"`],
    viaCmd: true,
  }
}

/**
 * Run a tool and collect its output. The executable is resolved first (see
 * resolveExecutable), so on Windows a `.cmd` stub runs through cmd.exe and a
 * `.exe` runs directly. A non-zero exit is returned, not thrown: callers decide
 * whether it is fatal.
 */
export function runCommand(
  name: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  const platform = process.platform
  const env = options.env ?? process.env
  const executable = resolveExecutable(name, { path: env.PATH, platform })
  if (executable === null) return Promise.reject(new ExecutableNotFoundError(name))

  let tool: ToolCommand
  try {
    tool = toolCommand(executable, args, { tool: name, env })
  } catch (error) {
    return Promise.reject(error)
  }
  return collectOutput({
    name,
    command: tool.command,
    args: tool.args,
    verbatim: tool.viaCmd,
    options,
    env,
  })
}

/** The error for a tool that printed past the cap. */
function outputLimitError(tool: string, limit: number): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.outputLimit,
    message: `The output of ${tool} exceeded ${limit} bytes`,
    why: 'The tool kept printing, so it was stopped',
    fix: 'Run the tool by hand to see what it is printing',
    preserved: STOPPED_PRESERVED,
  })
}

/** The error for a tool that ran past its timeout. */
function toolTimeoutError(tool: string, timeoutMs: number): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.toolTimeout,
    message: `The tool ${tool} did not finish within ${timeoutMs} ms`,
    why: `It was still running after ${timeoutMs} milliseconds, so it was stopped`,
    fix: 'Run the tool by hand to see why it hangs',
    preserved: STOPPED_PRESERVED,
  })
}

/**
 * Stop the whole tool. On Windows child.kill() ends only the immediate child,
 * and a .cmd shim's real tool is a grandchild that would keep the pipes open,
 * so the tree is ended first; the pipes are destroyed so the caller settles
 * regardless.
 */
function stopTool(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch {
      // taskkill may be unavailable or the child already gone
    }
  }
  child.kill()
  child.stdout?.destroy()
  child.stderr?.destroy()
}

/** One resolved tool invocation, ready to spawn. */
interface ToolRun {
  name: string
  command: string
  args: readonly string[]
  /** True for a cmd.exe shim, whose command line is one verbatim string. */
  verbatim: boolean
  options: RunOptions
  env: NodeJS.ProcessEnv
}

/** The error for a tool whose caller aborted it. */
function toolAbortError(tool: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.runCancelled,
    message: `The tool ${tool} was aborted by its caller`,
    why: 'The abort signal fired while the tool was running, so it was stopped',
    fix: 'Retry without cancelling, or fix why the run was aborted',
    preserved: STOPPED_PRESERVED,
  })
}

/** Spawn the tool and collect its output, stopping it at the cap, timeout, or abort. */
function collectOutput(run: ToolRun): Promise<RunResult> {
  const { name, command, args, verbatim, options, env } = run
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted === true) {
      reject(toolAbortError(name))
      return
    }
    const child = spawnTool(command, args, verbatim, options, env)
    const limit = options.maxOutputBytes ?? MAX_OUTPUT_BYTES
    const timeoutMs = options.timeoutMs
    let stdout = ''
    let stderr = ''
    // UTF-8 bytes, not UTF-16 code units: setEncoding('utf8') keeps characters
    // whole across chunks, and Buffer.byteLength counts what a pipe carries.
    let outputBytes = 0
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const onAbort = (): void => fail(toolAbortError(name))
    /** Mark the run done once, clearing the timeout; false when already done. */
    const settle = (): boolean => {
      if (settled) return false
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      return true
    }
    const fail = (error: Error): void => {
      if (!settle()) return
      stopTool(child)
      reject(error)
    }
    const onData = (chunk: string, target: 'stdout' | 'stderr'): void => {
      if (settled) return
      if (target === 'stdout') stdout += chunk
      else stderr += chunk
      outputBytes += Buffer.byteLength(chunk)
      if (outputBytes > limit) fail(outputLimitError(name, limit))
    }
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => fail(toolTimeoutError(name, timeoutMs)), timeoutMs)
      timer.unref()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => onData(chunk, 'stdout'))
    child.stderr.on('data', (chunk: string) => onData(chunk, 'stderr'))
    child.on('error', (error) => {
      if (settle()) reject(error)
    })
    child.on('close', (code) => {
      if (settle()) resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

function spawnTool(
  command: string,
  args: readonly string[],
  verbatim: boolean,
  options: RunOptions,
  env: NodeJS.ProcessEnv,
): ChildProcessByStdio<null, Readable, Readable> {
  return spawn(command, args, {
    cwd: options.cwd,
    env,
    windowsVerbatimArguments: verbatim,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}
