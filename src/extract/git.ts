import { mkdirSync, rmSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { ExecutableNotFoundError, runCommand } from '../core/exec/exec.ts'
import type { GitCapability } from './extractor.ts'

/** A git command that exited non-zero. */
export class GitError extends Error {
  readonly args: readonly string[]
  readonly code: number
  readonly stderr: string

  constructor(args: readonly string[], code: number, stderr: string) {
    super(`git ${args.join(' ')} failed with exit code ${code}${stderr ? `: ${stderr}` : ''}`)
    this.name = 'GitError'
    this.args = args
    this.code = code
    this.stderr = stderr
  }
}

/** Extraction of an archived commit failed after git wrote the archive. */
export class ExportError extends Error {
  readonly stderr: string

  constructor(message: string, stderr: string) {
    super(message)
    this.name = 'ExportError'
    this.stderr = stderr
  }
}

export interface GitOptions {
  env?: NodeJS.ProcessEnv | undefined
  /** Stop a hung git after this many milliseconds (see runCommand). */
  timeoutMs?: number | undefined
}

async function git(
  args: readonly string[],
  cwd: string,
  options: GitOptions = {},
): Promise<string> {
  const result = await runCommand('git', args, {
    cwd,
    env: options.env,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
  if (result.code !== 0) throw new GitError(args, result.code, result.stderr.trim())
  return result.stdout.trim()
}

/** The commit HEAD points at. Read-only. */
export function gitHead(repoPath: string, options: GitOptions = {}): Promise<string> {
  return git(['rev-parse', 'HEAD'], repoPath, options)
}

/** Resolve a revision to a full commit id. Read-only. */
export function resolveCommit(
  repoPath: string,
  rev: string,
  options: GitOptions = {},
): Promise<string> {
  return git(['rev-parse', '--verify', `${rev}^{commit}`], repoPath, options)
}

export async function isGitRepository(
  repoPath: string,
  options: GitOptions = {},
): Promise<boolean> {
  try {
    await git(['rev-parse', '--git-dir'], repoPath, options)
    return true
  } catch (error) {
    // A missing git is an environment problem, not "not a repository".
    if (error instanceof ExecutableNotFoundError) throw error
    return false
  }
}

export interface OriginRepository {
  owner: string
  name: string
}

/** Parse a GitHub remote URL (https or ssh) into owner and repository name. */
export function parseGitHubRemote(url: string): OriginRepository | null {
  const trimmed = url.trim()
  const patterns = [
    /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/,
    /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/,
    /^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/,
  ]
  for (const pattern of patterns) {
    const match = trimmed.match(pattern)
    if (match?.[1] !== undefined && match[2] !== undefined) {
      return { owner: match[1], name: match[2] }
    }
  }
  return null
}

/** Owner and name from the `origin` remote, or null when there is none. */
export async function originRepository(
  repoPath: string,
  options: GitOptions = {},
): Promise<OriginRepository | null> {
  let url: string
  try {
    url = await git(['remote', 'get-url', 'origin'], repoPath, options)
  } catch (error) {
    // A missing git is an environment problem, not "no remote".
    if (error instanceof ExecutableNotFoundError) throw error
    return null
  }
  return parseGitHubRemote(url)
}

/** Forward slashes: every tool accepts them and MSYS tools mangle backslashes. */
function slashPath(value: string): string {
  return value.replace(/\\/g, '/')
}

/**
 * Export one commit into a directory: git writes the commit's tree as a tar
 * archive (never the working tree), which is then unpacked. The directory is
 * replaced, so a rebuild of the same pin starts from a clean copy.
 */
export async function exportCommit(
  repoPath: string,
  commit: string,
  destDir: string,
  options: GitOptions = {},
): Promise<void> {
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })
  const tarPath = `${destDir}.tar`
  try {
    await git(['archive', '--format=tar', `--output=${tarPath}`, commit], repoPath, options)
    // tar runs beside the archive and gets its bare name: GNU tar reads a
    // colon in an archive name (D:\...) as a remote host. The destination uses
    // forward slashes, which every tar accepts and MSYS tar needs.
    const result = await runCommand('tar', ['-xf', basename(tarPath), '-C', slashPath(destDir)], {
      cwd: dirname(tarPath),
      env: options.env,
    })
    if (result.code !== 0) {
      const detail = result.stderr.trim()
      throw new ExportError(
        `Unpacking the export of ${commit} failed with exit code ${result.code}` +
          (detail === '' ? '' : `: ${detail}`),
        detail,
      )
    }
  } finally {
    rmSync(tarPath, { force: true })
  }
}

/** Files a commit changed, measured against its first parent. Read-only. */
export async function touchedFiles(
  repoPath: string,
  commit: string,
  options: GitOptions = {},
): Promise<string[]> {
  // `--diff-merges=first-parent`: a merge shows what it brought in, not the
  // union of both parents. `--root` covers a repository's first commit.
  const output = await git(
    [
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      '--root',
      '--diff-merges=first-parent',
      '-z',
      commit,
    ],
    repoPath,
    options,
  )
  return output.split('\0').filter((path) => path !== '')
}

/** A revision is passed as a value, never read as an option. */
function isSafeRevision(rev: string): boolean {
  return rev !== '' && !rev.startsWith('-') && !/\s/.test(rev)
}

/** Variables that would point git at another repository, index or object store. */
const REDIRECTING_GIT_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
] as const

/**
 * The caller's environment with every variable that could redirect git
 * removed: a capability is bound to one repository and reads only that one.
 * Everything else, PATH and HOME included, is kept.
 */
function safeGitEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const safe = { ...(env ?? process.env) }
  for (const name of REDIRECTING_GIT_VARS) delete safe[name]
  return safe
}

/**
 * The read-only plumbing extractors receive for one repository. Both methods
 * run fixed read-only commands on a checked revision, so no argument can make
 * them write. An unknown revision resolves to null; a commit that resolved but
 * cannot be listed throws a GitError, which the extractor reports.
 */
export function gitCapability(repoPath: string, options: GitOptions = {}): GitCapability {
  const safe: GitOptions = { ...options, env: safeGitEnv(options.env) }
  const resolveRevision = (rev: string): Promise<string> => resolveCommit(repoPath, rev, safe)
  const listTouched = (commit: string): Promise<string[]> => touchedFiles(repoPath, commit, safe)
  return {
    async resolveCommit(rev: string): Promise<string | null> {
      if (!isSafeRevision(rev)) return null
      try {
        return await resolveRevision(rev)
      } catch (error) {
        if (error instanceof GitError) return null
        throw error
      }
    },
    async touchedFiles(commit: string): Promise<string[]> {
      if (!isSafeRevision(commit)) return []
      return listTouched(commit)
    },
  }
}
