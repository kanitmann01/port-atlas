import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorMessage } from './support.ts'
import { type AstOutput, astOutputSchema, type PythonFacts } from './types.ts'

/** The AST script next to this module, run by the Python interpreter. */
const SCRIPT_PATH = fileURLToPath(new URL('./agent-desk-ast.py', import.meta.url))

/** What a finished process left behind; a non-zero code is returned, not thrown. */
export interface ProcessResult {
  code: number
  stdout: string
  stderr: string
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
export function resolveExecutable(name: string): string | null {
  const platform = process.platform
  const pathValue = process.env.PATH ?? ''
  const dirs = pathValue.split(platform === 'win32' ? ';' : ':').filter((dir) => dir !== '')

  if (platform === 'win32') {
    const pathext = process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD'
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
export function findPython(): string | null {
  for (const name of ['python3', 'python']) {
    const found = resolveExecutable(name)
    if (found !== null) return found
  }
  return null
}

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

/**
 * Quote one argument for cmd.exe. Windows `.cmd` and `.bat` stubs can only run
 * through the command interpreter; plain executables are spawned directly.
 * `%` is escaped with `^` where cmd allows it (an unquoted argument); inside
 * quotes cmd offers no escape, so a `%NAME%` pattern in a quoted path is a
 * known residual limitation.
 */
function quoteForCmd(value: string): string {
  if (value === '') return '""'
  if (/[\s"&|<>^()]/.test(value)) return `"${value.replace(/"/g, '""')}"`
  return value.replace(/%/g, '^%')
}

/** How long a child may run before it is killed, unless a caller asks otherwise. */
export const DEFAULT_TIMEOUT_MS = 120_000

/** Run a program and collect its output, bounded and time-limited so a runaway child is killed. */
export function runProcess(
  executable: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv | undefined; timeoutMs?: number | undefined } = {},
): Promise<ProcessResult> {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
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
    let settled = false
    let timer: NodeJS.Timeout | undefined

    const finish = (error: Error | null, result?: ProcessResult): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (error !== null) {
        child.kill()
        reject(error)
      } else if (result !== undefined) {
        resolve(result)
      }
    }

    timer = setTimeout(
      () => finish(new Error(`Process timed out after ${timeoutMs} ms`)),
      timeoutMs,
    )
    timer.unref()

    const collect = (target: 'stdout' | 'stderr') => (chunk: string) => {
      if (settled) return
      if (target === 'stdout') stdout += chunk
      else stderr += chunk
      if (stdout.length + stderr.length > MAX_OUTPUT_BYTES) {
        finish(new Error(`Output exceeded ${MAX_OUTPUT_BYTES} bytes`))
      }
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', collect('stdout'))
    child.stderr.on('data', collect('stderr'))
    child.on('error', (error) => finish(error))
    child.on('close', (code) => finish(null, { code: code ?? 1, stdout, stderr }))
  })
}

/** Run the AST script over the export; no Python file means no interpreter needed. */
export async function readPythonFacts(
  exportDir: string,
  files: readonly string[],
): Promise<PythonFacts> {
  const empty: PythonFacts = { astFiles: [], handlers: [], issues: [] }
  if (!files.some((file) => file.endsWith('.py'))) return empty
  const interpreter = findPython()
  if (interpreter === null) {
    return {
      ...empty,
      issues: [
        {
          path: 'python3',
          message:
            'No Python interpreter found on PATH (tried python3 and python); install Python 3 to parse the Python registries',
        },
      ],
    }
  }
  let result: ProcessResult
  try {
    result = await runProcess(interpreter, ['-I', SCRIPT_PATH, exportDir])
  } catch (error) {
    return {
      ...empty,
      issues: [
        { path: 'agent-desk-ast.py', message: `The AST script failed: ${errorMessage(error)}` },
      ],
    }
  }
  if (result.code !== 0) {
    const detail = result.stderr.trim()
    return {
      ...empty,
      issues: [
        {
          path: 'agent-desk-ast.py',
          message: `The AST script failed with exit code ${result.code}${detail === '' ? '' : `: ${detail}`}`,
        },
      ],
    }
  }
  let output: AstOutput
  try {
    const json: unknown = JSON.parse(result.stdout)
    const parsed = astOutputSchema.safeParse(json)
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')
      return {
        ...empty,
        issues: [
          {
            path: 'agent-desk-ast.py',
            message: `The AST script wrote an invalid payload: ${detail}`,
          },
        ],
      }
    }
    output = parsed.data
  } catch (error) {
    return {
      ...empty,
      issues: [
        {
          path: 'agent-desk-ast.py',
          message: `The AST script wrote invalid JSON: ${errorMessage(error)}`,
        },
      ],
    }
  }
  const astFiles = output.files ?? []
  const issues = astFiles
    .filter((file) => file.error !== undefined)
    .map((file) => ({
      path: file.path,
      ...(file.line === undefined ? {} : { line: file.line }),
      message: `Could not parse the Python file: ${file.error}`,
    }))
  return { astFiles, handlers: output.handlers ?? [], issues }
}
