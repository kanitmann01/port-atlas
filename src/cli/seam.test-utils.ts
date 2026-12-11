import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveExecutable } from '../core/exec/exec.ts'
import { GraphStore } from '../core/graph/store.ts'
import { CACHE_DIR, DB_FILE } from '../core/workspace/config.ts'
import {
  createSeam,
  git,
  initRepo,
  type Seam,
  type SeamOptions,
  type StubCall,
} from '../testing/workspace-fixture.ts'
import { runCli } from './commands.ts'

export type { Seam, SeamOptions, StubCall }
export { createSeam, git, initRepo }

/** The real entry point, so the process tests exercise the shipped command. */
export const CLI_PATH = fileURLToPath(new URL('./main.ts', import.meta.url))

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

/** An environment without any substrate tool: no stub and no real one. */
export function withoutSubstrate(seam: Seam): NodeJS.ProcessEnv {
  const dirs = (seam.env.PATH ?? '').split(delimiter).filter((entry) => {
    if (entry === seam.stubDir) return false
    return (
      resolveExecutable('graphify', { path: entry }) === null &&
      resolveExecutable('graphify-ts', { path: entry }) === null
    )
  })
  const env: NodeJS.ProcessEnv = { ...seam.env, PATH: dirs.join(delimiter) }
  delete env.ATLAS_STUB_LOG
  return env
}

/** Run the command line in process, with the same io contract as main.ts. */
export async function runInProcess(
  seam: Seam,
  args: readonly string[],
  env: NodeJS.ProcessEnv = seam.env,
): Promise<CommandResult> {
  let stdout = ''
  let stderr = ''
  const code = await runCli(args, {
    cwd: seam.workspace,
    env,
    stdout: (text) => {
      stdout += `${text}\n`
    },
    stderr: (text) => {
      stderr += `${text}\n`
    },
  })
  return { code, stdout, stderr }
}

/** Run the command line as a real node process. */
export function runAsProcess(
  seam: Seam,
  args: readonly string[],
  env: NodeJS.ProcessEnv = seam.env,
): CommandResult {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: seam.workspace,
    env,
    encoding: 'utf8',
  })
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
}

/** The argv of every stub invocation, in order. */
export function stubCalls(seam: Seam): StubCall[] {
  if (!existsSync(seam.callsFile)) return []
  return readFileSync(seam.callsFile, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as StubCall)
}

/** Parse the JSON a command printed. */
export function parseJson<T = unknown>(result: CommandResult): T {
  return JSON.parse(result.stdout) as T
}

/** Open the workspace database the way the console would. */
export function openSeamStore(seam: Seam): GraphStore {
  return new GraphStore(join(seam.workspace, CACHE_DIR, DB_FILE))
}
