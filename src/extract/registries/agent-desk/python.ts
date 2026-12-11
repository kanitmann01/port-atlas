import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type RunResult, resolveExecutable, runCommand } from '../../../core/exec/exec.ts'
import { errorMessage } from './support.ts'
import { type AstOutput, astOutputSchema, type PythonFacts } from './types.ts'

/**
 * The AST script next to this module, resolved when it runs and never at
 * load: a console test runs under jsdom, where the global URL resolves
 * relative paths against the document base, so `new URL(..., import.meta.url)`
 * is not the file URL it looks like. fileURLToPath on the string is safe.
 */
function scriptPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'agent-desk-ast.py')
}

/** The Python interpreter to run the AST script with: python3, then python. */
export function findPython(): string | null {
  for (const name of ['python3', 'python']) {
    const found = resolveExecutable(name)
    if (found !== null) return found
  }
  return null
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
  let result: RunResult
  try {
    // -I isolates the interpreter from the user site directory and PYTHON*
    // variables: the export it reads is untrusted input.
    result = await runCommand(interpreter, ['-I', scriptPath(), exportDir])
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
