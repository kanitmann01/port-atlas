import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'

/** What a finished process left behind; a non-zero code is returned, not thrown. */
export interface ProcessResult {
  code: number
  stdout: string
  stderr: string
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
 * Find an executable the way a shell would: on Windows every PATH entry is
 * tried with the name as given and then with each PATHEXT extension, so a
 * `.cmd` stub and a real `.exe` are both found; on POSIX the file must carry
 * the execute bit.
 */
export function resolveExecutable(name: string, options: ResolveOptions = {}): string | null {
  const platform = options.platform ?? process.platform
  const pathValue = options.path ?? process.env.PATH ?? ''
  const dirs = pathValue.split(platform === 'win32' ? ';' : ':').filter((dir) => dir !== '')

  if (platform === 'win32') {
    const pathext = options.pathext ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD'
    const extensions = pathext
      .split(';')
      .map((ext) => ext.trim())
      .filter((ext) => ext !== '')
    for (const dir of dirs) {
      const base = join(dir, name)
      for (const candidate of [base, ...extensions.map((ext) => `${base}${ext}`)]) {
        if (isFile(candidate)) return candidate
      }
    }
    return null
  }

  for (const dir of dirs) {
    const candidate = join(dir, name)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

/** The Python interpreter to run the AST script with: python3, then python. */
export function findPython(options: ResolveOptions = {}): string | null {
  for (const name of ['python3', 'python']) {
    const found = resolveExecutable(name, options)
    if (found !== null) return found
  }
  return null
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

/** Run a program and collect its output, bounded to keep a runaway child in check. */
export function runProcess(
  executable: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv | undefined } = {},
): Promise<ProcessResult> {
  const env = options.env ?? process.env
  const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)
  const command = isCmdShim ? (env.ComSpec ?? 'cmd.exe') : executable
  const commandArgs = isCmdShim
    ? ['/d', '/s', '/c', [executable, ...args].map(quoteForCmd).join(' ')]
    : [...args]

  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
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
        reject(new Error(`Output exceeded ${MAX_OUTPUT_BYTES} bytes`))
        return
      }
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}
