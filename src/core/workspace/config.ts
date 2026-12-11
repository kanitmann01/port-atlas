import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { type SubstrateName, substrateNameSchema } from '../../shared/contracts.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'

/** Tracked workspace config at the workspace root. */
export const CONFIG_FILE = 'atlas.config.json'
/** Tracked registry folder for durable decisions. */
export const REGISTRY_DIR = 'registry'
/** Ignored cache folder for exports, extraction output and the database. */
export const CACHE_DIR = '.atlas'
/** The SQLite graph database inside the cache. */
export const DB_FILE = 'graph.db'

export const repositoryRoleSchema = z.enum(['source', 'target'])
export type RepositoryRole = z.infer<typeof repositoryRoleSchema>

export const githubRepositorySchema = z.object({
  owner: z.string().min(1),
  name: z.string().min(1),
})
export type GithubRepository = z.infer<typeof githubRepositorySchema>

/**
 * A repository name becomes a folder name under the cache, so it must be one
 * safe path segment: letters, digits, dot, underscore or hyphen, starting with
 * a letter or digit.
 */
export const REPOSITORY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const REPOSITORY_NAME_MAX = 100
export const repositoryNameSchema = z
  .string()
  .min(1)
  .max(REPOSITORY_NAME_MAX)
  .regex(
    REPOSITORY_NAME_PATTERN,
    'Repository names are letters, digits, dot, underscore or hyphen, starting with a letter or digit',
  )

export const repositoryConfigSchema = z.object({
  name: repositoryNameSchema,
  /** Local path, relative to the workspace root when on the same drive. */
  path: z.string().min(1),
  role: repositoryRoleSchema,
  github: githubRepositorySchema,
})
export type RepositoryConfig = z.infer<typeof repositoryConfigSchema>

export const workspaceConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    repositories: z.array(repositoryConfigSchema).length(2),
    adapters: z.object({ substrate: substrateNameSchema }),
    runner: z.string().min(1),
  })
  .superRefine((config, ctx) => {
    for (const role of ['source', 'target'] as const) {
      const count = config.repositories.filter((repository) => repository.role === role).length
      if (count !== 1) {
        ctx.addIssue({
          code: 'custom',
          message: `Exactly one ${role} repository is required, found ${count}`,
          path: ['repositories'],
        })
      }
    }
    const names = new Set(config.repositories.map((repository) => repository.name))
    if (names.size !== config.repositories.length) {
      ctx.addIssue({
        code: 'custom',
        message: 'Repository names must be unique',
        path: ['repositories'],
      })
    }
  })
export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>

export interface Workspace {
  root: string
  config: WorkspaceConfig
  configPath: string
  registryDir: string
  cacheDir: string
}

function issuesText(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ')
}

export function workspaceFrom(root: string, config: WorkspaceConfig): Workspace {
  const absoluteRoot = resolve(root)
  return {
    root: absoluteRoot,
    config,
    configPath: join(absoluteRoot, CONFIG_FILE),
    registryDir: join(absoluteRoot, REGISTRY_DIR),
    cacheDir: join(absoluteRoot, CACHE_DIR),
  }
}

/** Read and validate the workspace config; errors carry a code and a fix. */
export function loadWorkspace(root: string): Workspace {
  const absoluteRoot = resolve(root)
  const configPath = join(absoluteRoot, CONFIG_FILE)
  if (!existsSync(configPath)) {
    throw new AtlasError({
      code: ATLAS_CODES.workspaceMissing,
      message: 'No Port Atlas workspace here',
      why: `${CONFIG_FILE} was not found in ${absoluteRoot}`,
      fix: 'Run atlas init in the workspace directory first',
    })
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.configInvalid,
      message: `${CONFIG_FILE} is not valid JSON`,
      why: error instanceof Error ? error.message : String(error),
      fix: 'Fix the file, or delete it and run atlas init again',
    })
  }
  const parsed = workspaceConfigSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AtlasError({
      code: ATLAS_CODES.configInvalid,
      message: `${CONFIG_FILE} is not a valid workspace config`,
      why: issuesText(parsed.error),
      fix: 'Fix the file, or delete it and run atlas init again',
    })
  }
  return workspaceFrom(absoluteRoot, parsed.data)
}

/** A repository path as the config stores it: relative, forward slashes, when possible. */
export function relativeToWorkspace(root: string, target: string): string {
  const rel = relative(resolve(root), resolve(target))
  if (rel === '') return '.'
  if (isAbsolute(rel)) return resolve(target)
  return rel.split(sep).join('/')
}

/** Resolve a configured repository path against the workspace root. */
export function repositoryPath(workspace: Workspace, repository: RepositoryConfig): string {
  return resolve(workspace.root, repository.path)
}

export function repositoryByRole(config: WorkspaceConfig, role: RepositoryRole): RepositoryConfig {
  const found = config.repositories.find((repository) => repository.role === role)
  if (found === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.configInvalid,
      message: `No ${role} repository is configured`,
      fix: 'Run atlas init again with both repository paths',
    })
  }
  return found
}

/**
 * Reads a repository's GitHub origin. Injected by the CLI so this module
 * stays free of repository access (the extract module owns that).
 */
export type OriginReader = (repositoryPath: string) => Promise<GithubRepository | null>

export interface InitOptions {
  root: string
  source?: string | undefined
  target?: string | undefined
  owner?: string | undefined
  substrate?: SubstrateName | undefined
  runner?: string | undefined
  readOrigin?: OriginReader | undefined
}

export interface InitResult {
  workspace: Workspace
  /** False when a config already existed and was kept as it is. */
  created: boolean
}

/**
 * Create the workspace: the tracked registry folder, the ignored cache folder
 * and the config naming both repositories, the substrate adapter and the
 * preferred runner. Running it again keeps the existing configuration.
 */
export async function initWorkspace(options: InitOptions): Promise<InitResult> {
  const root = resolve(options.root)
  if (existsSync(join(root, CONFIG_FILE))) {
    const workspace = loadWorkspace(root)
    ensureWorkspaceFolders(root)
    return { workspace, created: false }
  }
  const repositories = [
    await repositoryEntry(root, 'source', options.source ?? '../agent-desk', options),
    await repositoryEntry(root, 'target', options.target ?? '../nexuus-bot', options),
  ]
  // Validate before creating any folder, so a bad configuration leaves nothing behind.
  const parsed = workspaceConfigSchema.safeParse({
    schemaVersion: 1,
    repositories,
    adapters: { substrate: options.substrate ?? 'graphify' },
    runner: options.runner ?? 'hermes',
  })
  if (!parsed.success) {
    throw new AtlasError({
      code: ATLAS_CODES.configInvalid,
      message: 'The workspace configuration is not valid',
      why: issuesText(parsed.error),
      fix: 'Check the repository paths: names must be unique and safe as folder names (letters, digits, dot, underscore or hyphen)',
    })
  }
  ensureWorkspaceFolders(root)
  writeFileSync(join(root, CONFIG_FILE), `${JSON.stringify(parsed.data, null, 2)}\n`, 'utf8')
  return { workspace: workspaceFrom(root, parsed.data), created: true }
}

function ensureWorkspaceFolders(root: string): void {
  const registryDir = join(root, REGISTRY_DIR)
  mkdirSync(registryDir, { recursive: true })
  if (readdirSync(registryDir).length === 0) {
    writeFileSync(join(registryDir, '.gitkeep'), '', 'utf8')
  }
  const cacheDir = join(root, CACHE_DIR)
  mkdirSync(cacheDir, { recursive: true })
  const ignorePath = join(cacheDir, '.gitignore')
  if (!existsSync(ignorePath)) writeFileSync(ignorePath, '*\n!.gitignore\n', 'utf8')
}

async function repositoryEntry(
  root: string,
  role: RepositoryRole,
  givenPath: string,
  options: InitOptions,
): Promise<RepositoryConfig> {
  const repositoryAbs = resolve(root, givenPath)
  if (!existsSync(repositoryAbs)) {
    throw new AtlasError({
      code: ATLAS_CODES.repoMissing,
      message: `The ${role} repository does not exist: ${givenPath}`,
      why: `${repositoryAbs} was not found`,
      fix: `Pass an existing path, for example atlas init --${role} <path>`,
    })
  }
  const origin = options.readOrigin === undefined ? null : await options.readOrigin(repositoryAbs)
  const directoryName = basename(repositoryAbs)
  const owner = options.owner ?? origin?.owner
  if (owner === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.configInvalid,
      message: `Cannot determine the GitHub owner of ${directoryName}`,
      why: `${repositoryAbs} has no GitHub origin remote and --owner was not given`,
      fix: 'Pass --owner <github-owner>',
    })
  }
  return {
    name: directoryName,
    path: relativeToWorkspace(root, repositoryAbs),
    role,
    github: { owner, name: origin?.name ?? directoryName },
  }
}
