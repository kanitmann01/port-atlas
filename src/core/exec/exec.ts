import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'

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
}

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

/**
 * Quote one argument for cmd.exe. Windows `.cmd` and `.bat` stubs can only run
 * through the command interpreter; plain executables are spawned directly.
 */
function quoteForCmd(value: string): string {
  if (value === '') return '""'
  if (!/[\s"&|<>^()]/.test(value)) return value
  return `"${value.replace(/"/g, '""')}"`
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

  const isCmdShim = platform === 'win32' && /\.(cmd|bat)$/i.test(executable)
  const command = isCmdShim ? (env.ComSpec ?? 'cmd.exe') : executable
  const commandArgs = isCmdShim
    ? [
        '/d',
        '/s',
        '/c',
        [executable, ...args].map(quoteForCmd).join(' '),
      ]
    : [...args]

  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: options.cwd,
      env,
      windowsVerbatimArguments: isCmdShim,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let overflow = false
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > MAX_OUTPUT_BYTES) overflow = true
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
      if (stderr.length > MAX_OUTPUT_BYTES) overflow = true
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (overflow) {
        reject(new Error(`Output of ${name} exceeded ${MAX_OUTPUT_BYTES} bytes`))
        return
      }
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}
