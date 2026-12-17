import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import {
  MAX_TIMEOUT_MS,
  type SubstrateName,
  substrateNameSchema,
  timeoutMsSchema,
} from '../../shared/contracts.ts'
import { behaviourCheckKindSchema } from '../../shared/vocab.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { ensureIdentityStore } from '../identity/store.ts'

/** Tracked workspace config at the workspace root. */
export const CONFIG_FILE = 'atlas.config.json'
/** Tracked registry folder for durable decisions. */
export const REGISTRY_DIR = 'registry'
/** Ignored cache folder for exports, extraction output and the database. */
export const CACHE_DIR = '.atlas'
/** The SQLite graph database inside the cache. */
export const DB_FILE = 'graph.db'

export { MAX_TIMEOUT_MS }

/** `preserved` line for errors raised while only reading a workspace. */
const READ_ONLY_PRESERVED = 'nothing was changed: the workspace was only read'
/** `preserved` line for errors raised before a workspace writes anything. */
const INIT_PRESERVED = 'nothing was changed: no workspace files were written'

export const repositoryRoleSchema = z.enum(['source', 'target'])
export type RepositoryRole = z.infer<typeof repositoryRoleSchema>

export const githubRepositorySchema = z.object({
  owner: z.string().min(1),
  name: z.string().min(1),
})
export type GithubRepository = z.infer<typeof githubRepositorySchema>

/**
 * A repository name from settings. It becomes the token before the colon in
 * a graph node id, so it must be one safe token: no colon, slash or space.
 * The tokens `shared` and `item` are reserved for evidence and port items.
 */
export const repositoryNameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    'Repository names start with a letter or digit and contain only letters, ' +
      'digits, dots, hyphens and underscores, with no colon, slash or space',
  )
  .refine(
    (name) => name !== 'shared' && name !== 'item',
    'Repository names shared and item are reserved graph node id tokens',
  )
export type RepositoryNameSetting = z.infer<typeof repositoryNameSchema>

/** Local path, relative to the workspace root when on the same drive. */
const repositoryPathSchema = z
  .string()
  .refine(
    (value) => value.trim().length > 0 && !value.includes('\0'),
    'Repository paths must not be empty',
  )

/**
 * The two repositories, named by role in workspace settings. Settings are
 * the only source of repository identity: no pair is built into the tool.
 */
export const repositoryConfigSchema = z.object({
  path: repositoryPathSchema,
  github: githubRepositorySchema,
  role: repositoryRoleSchema,
  name: repositoryNameSchema,
})
export type RepositoryConfig = z.infer<typeof repositoryConfigSchema>

/**
 * Selectable extractor adapter kinds per registry/document slot. The first
 * kind in each list is today's implementation and the default when a slot
 * is absent from settings; each `*-alias` kind maps to the same factory
 * registered under that second name, so a non-default selection is visible
 * in the build summary without changing the extracted output.
 */
export const ADAPTER_KINDS = {
  sourceRegistry: ['agent-desk-registry', 'source-registry-alias'],
  targetRegistry: ['target-registry', 'target-registry-alias'],
  sourceFlows: ['source-flows', 'source-flows-alias'],
  targetFlows: ['target-flows', 'target-flows-alias'],
  decisions: ['decisions', 'decisions-alias'],
} as const
export type AdapterKindSlot = keyof typeof ADAPTER_KINDS
export interface ResolvedAdapterKinds {
  sourceRegistry: string
  targetRegistry: string
  sourceFlows: string
  targetFlows: string
  decisions: string
}
export const DEFAULT_ADAPTER_KINDS: ResolvedAdapterKinds = {
  sourceRegistry: ADAPTER_KINDS.sourceRegistry[0],
  targetRegistry: ADAPTER_KINDS.targetRegistry[0],
  sourceFlows: ADAPTER_KINDS.sourceFlows[0],
  targetFlows: ADAPTER_KINDS.targetFlows[0],
  decisions: ADAPTER_KINDS.decisions[0],
}

const adapterKindSchema = z.string().min(1)

/**
 * Repository-relative path pattern for the authoritative implementation
 * contract. Patterns use forward slashes and glob syntax (`*`, `**`, `?`);
 * absolute paths, backslashes and `..` segments are refused so a contract
 * can never name a file outside the target worktree.
 */
export const pathPatternSchema = z
  .string()
  .min(1)
  .refine(
    (value) => !value.includes('\0') && !value.includes('\\'),
    'Patterns use forward slashes and no null bytes',
  )
  .refine(
    (value) => !isAbsolute(value) && !/^[A-Za-z]:/.test(value),
    'Patterns are repository-relative',
  )
  .refine(
    (value) => !value.split('/').some((segment) => segment === '..'),
    'Patterns must not contain parent traversal segments',
  )
  .refine((value) => !value.split('/').includes('.git'), 'Patterns must not select .git metadata')
export type PathPattern = z.infer<typeof pathPatternSchema>

/** One validation command: an argv array run directly, never a shell string. */
export const validationCommandConfigSchema = z
  .object({
    id: z.string().min(1).optional(),
    argv: z.array(z.string().min(1)).min(1),
    timeoutMs: timeoutMsSchema.optional(),
  })
  .strict()
export type ValidationCommandConfig = z.infer<typeof validationCommandConfigSchema>

/**
 * One generated artifact declaration: the authoritative source patterns
 * that produce the artifact, the artifact patterns themselves, and the argv
 * command that reproduces them from those sources.
 */
export const generatedArtifactConfigSchema = z
  .object({
    id: z.string().min(1).optional(),
    sources: z.array(pathPatternSchema).min(1),
    artifacts: z.array(pathPatternSchema).min(1),
    reproduce: z.array(z.string().min(1)).min(1),
    timeoutMs: timeoutMsSchema.optional(),
  })
  .strict()
export type GeneratedArtifactConfig = z.infer<typeof generatedArtifactConfigSchema>

/**
 * Optional candidate selection for undeclared same-stem runtime duplicate
 * detection. `patterns` selects candidate runtime files (including ignored
 * and test directories); `allow` exempts unrelated same-stem files such as
 * documentation that is neither authoritative nor generated.
 */
export const runtimeTwinsConfigSchema = z
  .object({
    patterns: z.array(pathPatternSchema).min(1),
    allow: z.array(pathPatternSchema).optional(),
  })
  .strict()
export type RuntimeTwinsConfig = z.infer<typeof runtimeTwinsConfigSchema>

/**
 * One declared required public API compatibility surface (decision D41).
 * Either a file path pattern or an exact symbol name (or both) names a
 * compatibility surface that is required API compatibility rather than
 * unnecessary overhead; `reason` documents why. This declaration only
 * classifies measurements: it never approves a breach or waives a gate.
 */
function isCatchAllCompatibilityPattern(pattern: string): boolean {
  const normalised = pattern.replace(/^\.\//, '').replace(/\/+$/, '')
  if (normalised === '') return true
  return !/[A-Za-z0-9_-]/.test(normalised)
}

export const compatibilityDeclarationSchema = z
  .object({
    path: pathPatternSchema.optional(),
    name: z.string().min(1).optional(),
    reason: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.path === undefined && entry.name === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'A requiredPublicApi entry needs a path pattern or a name',
        path: [],
      })
    }
    if (entry.path !== undefined && isCatchAllCompatibilityPattern(entry.path)) {
      ctx.addIssue({
        code: 'custom',
        message:
          'compatibility.requiredPublicApi path must name at least one literal path character or extension, not a catch-all pattern',
        path: ['path'],
      })
    }
  })
export type CompatibilityDeclarationConfig = z.infer<typeof compatibilityDeclarationSchema>

/** Optional compatibility-surface declaration attached to the authoritative contract. */
export const compatibilityConfigSchema = z
  .object({
    requiredPublicApi: z.array(compatibilityDeclarationSchema).optional(),
  })
  .strict()
export type CompatibilityConfig = z.infer<typeof compatibilityConfigSchema>

function duplicatePatterns(patterns: readonly string[] | undefined): string[] {
  if (patterns === undefined) return []
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const pattern of patterns) {
    if (seen.has(pattern)) duplicates.add(pattern)
    seen.add(pattern)
  }
  return [...duplicates]
}

/**
 * Language-neutral authoritative implementation contract (issue #196).
 * Nothing here names a language, extension or tool: settings declare which
 * paths are authoritative, which commands validate them, which artifacts
 * are reproducible outputs, how tests execute and which runtime twins are
 * suspect. Every object is strict so a typo cannot silently disable a check.
 */
export const authoritativeImplementationConfigSchema = z
  .object({
    sources: z
      .object({
        include: z.array(pathPatternSchema).min(1),
        exclude: z.array(pathPatternSchema).optional(),
      })
      .strict(),
    validationCommands: z.array(validationCommandConfigSchema).min(1),
    generatedArtifacts: z.array(generatedArtifactConfigSchema).optional(),
    runtimeTwins: runtimeTwinsConfigSchema.optional(),
    compatibility: compatibilityConfigSchema.optional(),
    tests: z
      .object({
        command: z.array(z.string().min(1)).min(1).optional(),
        timeoutMs: timeoutMsSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((contract, ctx) => {
    if (contract.runtimeTwins === undefined && (contract.generatedArtifacts ?? []).length === 0) {
      ctx.addIssue({
        code: 'custom',
        message:
          'runtimeTwins.patterns or at least one generatedArtifacts declaration is required so runtime duplicate detection is not silently disabled',
        path: ['runtimeTwins'],
      })
    }
    const commandIds = contract.validationCommands.map((command, index) =>
      command.id === undefined ? `validation-${index + 1}` : command.id,
    )
    if (new Set(commandIds).size !== commandIds.length) {
      ctx.addIssue({
        code: 'custom',
        message: `Validation command ids must be unique, found ${commandIds.join(', ')}`,
        path: ['validationCommands'],
      })
    }
    const artifactIds = (contract.generatedArtifacts ?? []).map((artifact, index) =>
      artifact.id === undefined ? `artifact-${index + 1}` : artifact.id,
    )
    if (new Set(artifactIds).size !== artifactIds.length) {
      ctx.addIssue({
        code: 'custom',
        message: `Generated artifact ids must be unique, found ${artifactIds.join(', ')}`,
        path: ['generatedArtifacts'],
      })
    }
    const compatibilityEntries = contract.compatibility?.requiredPublicApi ?? []
    const compatibilityKeys = compatibilityEntries.map((entry) =>
      entry.path === undefined ? `name:${entry.name}` : `path:${entry.path}`,
    )
    if (new Set(compatibilityKeys).size !== compatibilityKeys.length) {
      const duplicates = compatibilityKeys.filter(
        (key, index) => compatibilityKeys.indexOf(key) !== index,
      )
      ctx.addIssue({
        code: 'custom',
        message: `compatibility.requiredPublicApi contains duplicate declaration(s): ${[...new Set(duplicates)].join(', ')}`,
        path: ['compatibility', 'requiredPublicApi'],
      })
    }
    const patternGroups: Array<[readonly string[] | undefined, Array<string | number>, string]> = [
      [contract.sources.include, ['sources', 'include'], 'sources.include'],
      [contract.sources.exclude, ['sources', 'exclude'], 'sources.exclude'],
      [contract.runtimeTwins?.patterns, ['runtimeTwins', 'patterns'], 'runtimeTwins.patterns'],
      [contract.runtimeTwins?.allow, ['runtimeTwins', 'allow'], 'runtimeTwins.allow'],
      ...((contract.generatedArtifacts ?? []).flatMap((artifact, index) => [
        [
          artifact.sources,
          ['generatedArtifacts', index, 'sources'],
          `generatedArtifacts.${index}.sources`,
        ],
        [
          artifact.artifacts,
          ['generatedArtifacts', index, 'artifacts'],
          `generatedArtifacts.${index}.artifacts`,
        ],
      ]) as Array<[readonly string[], Array<string | number>, string]>),
    ]
    for (const [patterns, path, label] of patternGroups) {
      const duplicates = duplicatePatterns(patterns)
      if (duplicates.length > 0) {
        ctx.addIssue({
          code: 'custom',
          message: `${label} contains duplicate pattern(s): ${duplicates.join(', ')}`,
          path,
        })
      }
    }
    const overlap = contract.sources.include.filter((pattern) =>
      (contract.sources.exclude ?? []).includes(pattern),
    )
    if (overlap.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message: `sources.include and sources.exclude overlap on: ${[...new Set(overlap)].join(', ')}`,
        path: ['sources'],
      })
    }
  })
export type AuthoritativeImplementationConfig = z.infer<
  typeof authoritativeImplementationConfigSchema
>

export const workspaceConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    repositories: z.array(repositoryConfigSchema).length(2),
    adapters: z.object({
      substrate: substrateNameSchema,
      sourceRegistry: adapterKindSchema.optional(),
      targetRegistry: adapterKindSchema.optional(),
      sourceFlows: adapterKindSchema.optional(),
      targetFlows: adapterKindSchema.optional(),
      decisions: adapterKindSchema.optional(),
    }),
    runner: z.string().min(1),
    /**
     * Where the published checklist lives inside the target repository
     * (ticket #74). Optional: workspaces configured before the field
     * existed publish to the default path in the checklist module.
     */
    checklist: z.object({ path: repositoryPathSchema }).optional(),
    /**
     * Default target test command and check kind for machine-generated
     * proof (ticket #150). Optional: workspaces configured before the field
     * existed stay valid and name no default; a prove run then needs the
     * command from the command line. testCommand is an argv array, never a
     * shell string, so no shell splitting or quoting is implied.
     */
    porting: z
      .object({
        /** Legacy direct test command; still accepted for old workspaces. */
        testCommand: z.array(z.string().min(1)).optional(),
        checkKind: behaviourCheckKindSchema.optional(),
        /**
         * Explicit authoritative implementation validation contract (issue
         * #196). Optional so existing workspaces stay readable; proving
         * refuses coded until it is configured.
         */
        authoritativeImplementation: authoritativeImplementationConfigSchema.optional(),
      })
      .optional(),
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
    for (const slot of Object.keys(ADAPTER_KINDS) as AdapterKindSlot[]) {
      const kind = config.adapters[slot]
      if (kind !== undefined && !(ADAPTER_KINDS[slot] as readonly string[]).includes(kind)) {
        ctx.addIssue({
          code: 'custom',
          message: `Unknown ${slot} adapter kind "${kind}" (known kinds: ${ADAPTER_KINDS[slot].join(', ')})`,
          path: ['adapters', slot],
        })
      }
    }
    const names = config.repositories.map((repository) => repository.name)
    if (new Set(names).size !== names.length) {
      ctx.addIssue({
        code: 'custom',
        message: `Repository names must be different, found ${names.join(', ')}`,
        path: ['repositories'],
      })
    }
  })
export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>

/** The configured adapter kind per slot, with today's implementations as defaults. */
export function adapterKindsOf(config: WorkspaceConfig): ResolvedAdapterKinds {
  const adapters = config.adapters as Partial<ResolvedAdapterKinds> | undefined
  return {
    sourceRegistry: adapters?.sourceRegistry ?? DEFAULT_ADAPTER_KINDS.sourceRegistry,
    targetRegistry: adapters?.targetRegistry ?? DEFAULT_ADAPTER_KINDS.targetRegistry,
    sourceFlows: adapters?.sourceFlows ?? DEFAULT_ADAPTER_KINDS.sourceFlows,
    targetFlows: adapters?.targetFlows ?? DEFAULT_ADAPTER_KINDS.targetFlows,
    decisions: adapters?.decisions ?? DEFAULT_ADAPTER_KINDS.decisions,
  }
}

export interface Workspace {
  root: string
  config: WorkspaceConfig
  configPath: string
  registryDir: string
  cacheDir: string
}

/** One line of zod issues, for an error's `why`: `path: message; path: message`. */
export function issuesText(error: z.ZodError): string {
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
      preserved: READ_ONLY_PRESERVED,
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
      preserved: READ_ONLY_PRESERVED,
    })
  }
  const parsed = workspaceConfigSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AtlasError({
      code: ATLAS_CODES.configInvalid,
      message: `${CONFIG_FILE} is not a valid workspace config`,
      why: issuesText(parsed.error),
      fix: 'Fix the file, or delete it and run atlas init again',
      preserved: READ_ONLY_PRESERVED,
    })
  }
  const workspace = workspaceFrom(absoluteRoot, parsed.data)
  assertDistinctRepositories(absoluteRoot, parsed.data.repositories, READ_ONLY_PRESERVED)
  return workspace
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

/**
 * Compare two paths as the file system does: the real path when it can be
 * read (a junction or a short name is the same folder), lower-cased on
 * Windows, whose file names are case-insensitive.
 */
export function samePath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalise = (value: string): string => {
    let real: string
    try {
      real = realpathSync.native(value)
    } catch {
      // A path that cannot be read compares by its resolved spelling.
      real = resolve(value)
    }
    return platform === 'win32' ? real.toLowerCase() : real
  }
  return normalise(a) === normalise(b)
}

/**
 * Refuse one folder for both roles, which would tag one repository's graph
 * twice. Init and the config read share this so a hand-edited config is
 * refused exactly like a bad command line.
 */
function assertDistinctRepositories(
  root: string,
  repositories: readonly RepositoryConfig[],
  preserved: string,
  why?: string,
): void {
  const source = repositories.find((repository) => repository.role === 'source')
  const target = repositories.find((repository) => repository.role === 'target')
  if (source === undefined || target === undefined) return
  const sourceAbs = resolve(root, source.path)
  if (!samePath(sourceAbs, resolve(root, target.path))) return
  throw new AtlasError({
    code: ATLAS_CODES.configInvalid,
    message: `The source and target repositories are the same folder: ${sourceAbs}`,
    why: why ?? `the config names ${source.path} for the source and ${target.path} for the target`,
    fix: 'Point the two repositories at different folders',
    preserved,
  })
}

export function repositoryByRole(config: WorkspaceConfig, role: RepositoryRole): RepositoryConfig {
  const found = config.repositories.find((repository) => repository.role === role)
  if (found === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.configInvalid,
      message: `No ${role} repository is configured`,
      why: `The workspace config lists no repository with the role ${role}`,
      fix: 'Run atlas init again with both repository paths',
      preserved: READ_ONLY_PRESERVED,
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
  /** Path of the source repository; required when creating a workspace. */
  source?: string | undefined
  /** Path of the target repository; required when creating a workspace. */
  target?: string | undefined
  /** Settings name of the source; defaults to its folder name. */
  sourceName?: string | undefined
  /** Settings name of the target; defaults to its folder name. */
  targetName?: string | undefined
  owner?: string | undefined
  substrate?: SubstrateName | undefined
  runner?: string | undefined
  readOrigin?: OriginReader | undefined
}

export interface InitResult {
  workspace: Workspace
  /** False when a config already existed and was kept as it is. */
  created: boolean
  /** Owner credential shown once when this init created the identity store/owner credential. */
  ownerCredential?: string | undefined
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
    const identity = ensureIdentityStore(workspace.registryDir)
    return {
      workspace,
      created: false,
      ...(identity.ownerCredential === undefined
        ? {}
        : { ownerCredential: identity.ownerCredential }),
    }
  }
  if (options.source === undefined || options.target === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.configInvalid,
      message: 'No repository paths were given',
      why:
        `init needs both repository paths; got --source ${options.source ?? '(none)'} ` +
        `and --target ${options.target ?? '(none)'}`,
      fix: 'Pass --source <path> and --target <path> naming the two repositories',
      preserved: INIT_PRESERVED,
    })
  }
  const sourcePath = options.source
  const targetPath = options.target
  const repositories = [
    await repositoryEntry(root, 'source', sourcePath, options),
    await repositoryEntry(root, 'target', targetPath, options),
  ]
  assertDistinctRepositories(
    root,
    repositories,
    INIT_PRESERVED,
    `--source was given as ${sourcePath} and --target as ${targetPath}`,
  )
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
      fix: 'Check the repository names and paths, then run atlas init again',
      preserved: INIT_PRESERVED,
    })
  }
  ensureWorkspaceFolders(root)
  writeFileSync(join(root, CONFIG_FILE), `${JSON.stringify(parsed.data, null, 2)}\n`, 'utf8')
  const identity = ensureIdentityStore(join(root, REGISTRY_DIR))
  return {
    workspace: workspaceFrom(root, parsed.data),
    created: true,
    ...(identity.ownerCredential === undefined
      ? {}
      : { ownerCredential: identity.ownerCredential }),
  }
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
      preserved: INIT_PRESERVED,
    })
  }
  const origin = options.readOrigin === undefined ? null : await options.readOrigin(repositoryAbs)
  const givenName = role === 'source' ? options.sourceName : options.targetName
  const configuredName = givenName ?? basename(repositoryAbs)
  const owner = options.owner ?? origin?.owner
  if (owner === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.configInvalid,
      message: `Cannot determine the GitHub owner of ${configuredName}`,
      why: `${repositoryAbs} has no GitHub origin remote and --owner was not given`,
      fix: 'Pass --owner <github-owner>',
      preserved: INIT_PRESERVED,
    })
  }
  const github = { owner, name: origin?.name ?? configuredName }
  const path = relativeToWorkspace(root, repositoryAbs)
  return { name: configuredName, path, role, github }
}
