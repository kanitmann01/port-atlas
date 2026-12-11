import type { AtlasError } from '../core/errors.ts'

export interface CliIo {
  cwd: string
  env: NodeJS.ProcessEnv
  stdout: (text: string) => void
  stderr: (text: string) => void
  /** True when stdin and stdout are a terminal; a command that asks checks it. */
  interactive?: boolean
  /** Ask a yes/no question when interactive. */
  confirm?: (question: string) => Promise<boolean>
}

export interface ErrorPayload {
  error: {
    code: string
    message: string
    why?: string
    fix?: string
    preserved?: string
  }
}

/** The JSON form of an error: the same anatomy as the text form. */
export function errorPayload(error: AtlasError): ErrorPayload {
  return {
    error: {
      code: error.code,
      message: error.message,
      ...(error.why === undefined ? {} : { why: error.why }),
      ...(error.fix === undefined ? {} : { fix: error.fix }),
      ...(error.preserved === undefined ? {} : { preserved: error.preserved }),
    },
  }
}

/** The text form of an error: code, what failed, why, fix, preserved. */
export function errorText(error: AtlasError): string {
  const lines = [`error ${error.code}: ${error.message}`]
  if (error.why !== undefined) lines.push(`  why: ${error.why}`)
  if (error.fix !== undefined) lines.push(`  fix: ${error.fix}`)
  if (error.preserved !== undefined) lines.push(`  preserved: ${error.preserved}`)
  return lines.join('\n')
}

export function shortCommit(commit: string | null): string {
  return commit === null ? '-' : commit.slice(0, 7)
}

/** Fixed-width cell for the text tables; long values are not truncated. */
export function cell(value: string, width: number): string {
  return value.length >= width ? value : value + ' '.repeat(width - value.length)
}
