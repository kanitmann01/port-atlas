import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {
  MappingEvidenceDraft,
  MappingEvidenceEntry,
  MappingEvidenceRecord,
} from '../shared/contracts.ts'
import { parseEvidencePointer } from '../shared/evidence.ts'
import { canonicalJson, type Json } from '../shared/json.ts'
import { isRepositoryToken } from '../shared/repos.ts'
import { GraphStore } from './graph/store.ts'
import { loadWorkspace, type RepositoryRole, type Workspace } from './workspace/config.ts'

function lineCountOf(text: string): number {
  if (text === '') return 0
  const parts = text.split('\n')
  return parts.length - (parts[parts.length - 1] === '' ? 1 : 0)
}

function recordPayload(record: MappingEvidenceDraft | MappingEvidenceRecord): MappingEvidenceDraft {
  return {
    pointer: record.pointer,
    repository: record.repository,
    kind: record.kind,
    ...(record.path === undefined ? {} : { path: record.path }),
    ...(record.startLine === undefined ? {} : { startLine: record.startLine }),
    ...(record.endLine === undefined ? {} : { endLine: record.endLine }),
    ...(record.lineCount === undefined ? {} : { lineCount: record.lineCount }),
    ...(record.side === undefined ? {} : { side: record.side }),
  }
}

export function mappingEvidenceDigest(record: MappingEvidenceDraft): string {
  return createHash('sha256')
    .update(canonicalJson(recordPayload(record) as unknown as Json))
    .digest('hex')
}

export function makeMappingEvidenceRecord(draft: MappingEvidenceDraft): MappingEvidenceRecord {
  const payload = recordPayload(draft)
  return { ...payload, digest: mappingEvidenceDigest(payload) }
}

/** Whether a stored record is internally coherent and its digest matches its facts. */
export function verifyMappingEvidenceRecord(record: MappingEvidenceRecord): boolean {
  const parsed = parseEvidencePointer(record.pointer)
  if (parsed === null) return false
  if (!isRepositoryToken(record.repository)) return false
  if (record.digest !== mappingEvidenceDigest(record)) return false
  if (parsed.kind === 'node') {
    if (record.kind !== 'node') return false
    if (parsed.repo !== record.repository) return false
    if (record.path !== parsed.filePath) return false
    if (record.startLine !== undefined || record.endLine !== undefined) return false
    if (record.path !== undefined && record.lineCount === undefined) return false
    return true
  }
  if (record.kind !== 'file') return false
  if (parsed.repo !== undefined && record.repository !== parsed.repo) return false
  if (record.path !== parsed.path) return false
  if (record.startLine !== parsed.startLine || record.endLine !== parsed.endLine) return false
  if (record.lineCount === undefined) return false
  const endLine = parsed.endLine ?? parsed.startLine
  if (parsed.startLine !== undefined && endLine !== undefined) {
    if (parsed.startLine > record.lineCount || endLine > record.lineCount) return false
  }
  return true
}

export interface GroundingContext {
  hasWorkspaceConfig: boolean
  hasRealRoots: boolean
  repositories: Map<string, { role: RepositoryRole; roots: string[] }>
  graphNodeIds: Set<string>
  hasGraph: boolean
  close(): void
}

interface LoadedGraph {
  store: GraphStore
  nodeIds: Set<string>
  pinnedCommits: Map<string, string>
}

function openGraph(registryDir: string): LoadedGraph | null {
  const dbPath = [
    join(dirname(registryDir), '.atlas', 'graph.db'),
    join(registryDir, '.atlas', 'graph.db'),
  ].find((candidate) => existsSync(candidate))
  if (dbPath === undefined) return null
  let store: GraphStore | null = null
  try {
    store = new GraphStore(dbPath, { readonly: true })
    const build = store.currentBuild()
    const nodes = store.listNodes().nodes
    const pinnedCommits = new Map<string, string>()
    if (build !== null) {
      for (const [name, value] of Object.entries(build.metadata.repos)) {
        if (
          value !== null &&
          typeof value === 'object' &&
          'commit' in value &&
          typeof value.commit === 'string'
        ) {
          pinnedCommits.set(name, value.commit)
        }
      }
    }
    return {
      store,
      nodeIds: new Set(nodes.map((node) => node.id)),
      pinnedCommits,
    }
  } catch {
    store?.close()
    return null
  }
}

function pinnedExportRoots(
  cacheDir: string,
  repositoryName: string,
  commit: string | undefined,
): string[] {
  const base = join(cacheDir, 'repos', repositoryName)
  if (!existsSync(base)) return []
  if (commit !== undefined) {
    const exact = join(base, commit)
    return existsSync(exact) && statSync(exact).isDirectory() ? [exact] : []
  }
  try {
    return readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(base, entry.name))
      .sort()
  } catch {
    return []
  }
}

/**
 * Open the real grounding sources for one workspace registry: configured
 * repositories, pinned exports under the workspace cache, and the current
 * graph build. Roots are ordered so source evidence prefers the pinned export
 * and target evidence prefers the configured repository.
 */
export function openGroundingContext(
  registryDir: string,
  providedWorkspace?: Workspace,
): GroundingContext {
  const graph = openGraph(registryDir)
  const workspaceRoot = [dirname(registryDir), registryDir].find((candidate) =>
    existsSync(join(candidate, 'atlas.config.json')),
  )
  const repositories = new Map<string, { role: RepositoryRole; roots: string[] }>()
  let hasWorkspaceConfig = false
  let workspace: Workspace | undefined = providedWorkspace
  if (workspace === undefined && workspaceRoot !== undefined) {
    try {
      workspace = loadWorkspace(workspaceRoot)
    } catch {
      workspace = undefined
    }
  }
  if (workspace !== undefined) {
    hasWorkspaceConfig = true
    for (const repository of workspace.config.repositories) {
      const configured = resolve(workspace.root, repository.path)
      const configuredRoot =
        existsSync(configured) && statSync(configured).isDirectory() ? configured : undefined
      const exports = pinnedExportRoots(
        workspace.cacheDir,
        repository.name,
        graph?.pinnedCommits.get(repository.name),
      )
      const roots =
        repository.role === 'source'
          ? [...exports, ...(configuredRoot === undefined ? [] : [configuredRoot])]
          : [...(configuredRoot === undefined ? [] : [configuredRoot]), ...exports]
      repositories.set(repository.name, { role: repository.role, roots })
    }
  }
  if (workspace === undefined) {
    const cacheDir = [join(dirname(registryDir), '.atlas'), join(registryDir, '.atlas')].find(
      (candidate) => existsSync(join(candidate, 'repos')),
    )
    if (cacheDir !== undefined) {
      const exportsBase = join(cacheDir, 'repos')
      try {
        for (const entry of readdirSync(exportsBase, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const roots = pinnedExportRoots(
            cacheDir,
            entry.name,
            graph?.pinnedCommits.get(entry.name),
          )
          if (roots.length > 0) repositories.set(entry.name, { role: 'source', roots })
        }
      } catch {
        // An unreadable export cache leaves no file roots; graph nodes still ground.
      }
    }
    if (repositories.size === 0) {
      const workspaceRoot = dirname(registryDir)
      if (resolve(join(workspaceRoot, 'registry')) === resolve(registryDir)) {
        try {
          for (const entry of readdirSync(workspaceRoot, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name.startsWith('.')) continue
            if (entry.name === 'registry') continue
            const root = join(workspaceRoot, entry.name)
            repositories.set(entry.name, { role: 'source', roots: [root] })
          }
        } catch {
          // No readable workspace root leaves no file roots.
        }
      }
    }
  }
  const hasRealRoots = [...repositories.values()].some((repository) => repository.roots.length > 0)
  return {
    hasWorkspaceConfig,
    hasRealRoots,
    repositories,
    graphNodeIds: graph?.nodeIds ?? new Set<string>(),
    hasGraph: graph !== null,
    close: () => graph?.store.close(),
  }
}

function insideRoot(root: string, path: string): boolean {
  const full = resolve(root, path)
  const rel = relative(resolve(root), full)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('..')
}

function liveFile(
  repository: string,
  path: string,
  context: GroundingContext,
  bounds?: { startLine?: number; endLine?: number },
): { lineCount: number } | null {
  const repo = context.repositories.get(repository)
  if (repo === undefined) return null
  for (const root of repo.roots) {
    if (!insideRoot(root, path)) continue
    const full = resolve(root, path)
    try {
      if (!statSync(full).isFile()) continue
      const text = readFileSync(full, 'utf8')
      const lineCount = lineCountOf(text)
      if (bounds?.startLine !== undefined) {
        const end = bounds.endLine ?? bounds.startLine
        if (bounds.startLine > lineCount || end > lineCount) continue
      }
      return { lineCount }
    } catch {}
  }
  return null
}

/**
 * Ground one live pointer against configured repositories, pinned exports,
 * graph nodes and real file line counts. Returns undefined when ungrounded.
 */
export function groundLivePointer(
  raw: string,
  context: GroundingContext,
  preferredRepository?: string,
): MappingEvidenceShow | undefined {
  const parsed = parseEvidencePointer(raw)
  if (parsed === null) return undefined
  const trimmed = raw.trim()
  if (parsed.kind === 'node') {
    const repoKnown =
      parsed.repo === 'shared' ||
      (parsed.repo !== undefined &&
        (context.repositories.has(parsed.repo) || context.repositories.size === 0))
    if (!repoKnown) return undefined
    if (preferredRepository !== undefined && parsed.repo !== preferredRepository) return undefined
    if (
      parsed.repo !== 'shared' &&
      context.repositories.size > 0 &&
      !context.repositories.has(parsed.repo)
    ) {
      return undefined
    }
    const hasNode = context.graphNodeIds.has(trimmed)
    if (!hasNode) {
      if (parsed.nodeKind !== 'File' || parsed.filePath === undefined || parsed.repo === 'shared') {
        return undefined
      }
      const file = liveFile(parsed.repo, parsed.filePath, context)
      if (file === null) return undefined
      return {
        pointer: raw,
        repository: parsed.repo,
        kind: 'node',
        path: parsed.filePath,
        lineCount: file.lineCount,
      }
    }
    if (parsed.repo !== 'shared' && parsed.filePath !== undefined) {
      const file = liveFile(parsed.repo, parsed.filePath, context)
      if (file === null) {
        return { pointer: raw, repository: parsed.repo, kind: 'node', path: parsed.filePath }
      }
      return {
        pointer: raw,
        repository: parsed.repo,
        kind: 'node',
        path: parsed.filePath,
        lineCount: file.lineCount,
      }
    }
    return {
      pointer: raw,
      repository: parsed.repo,
      kind: 'node',
      ...(parsed.filePath === undefined ? {} : { path: parsed.filePath }),
    }
  }
  if (
    preferredRepository !== undefined &&
    parsed.repo !== undefined &&
    parsed.repo !== preferredRepository
  ) {
    return undefined
  }
  const repositories =
    preferredRepository !== undefined
      ? [preferredRepository]
      : parsed.repo !== undefined
        ? [parsed.repo]
        : [...context.repositories.keys()].sort()
  for (const repository of repositories) {
    if (!context.repositories.has(repository)) continue
    const bounds = {
      ...(parsed.startLine === undefined ? {} : { startLine: parsed.startLine }),
      ...(parsed.endLine === undefined ? {} : { endLine: parsed.endLine }),
    }
    const file = liveFile(repository, parsed.path, context, bounds)
    if (file === null) continue
    return {
      pointer: raw,
      repository,
      kind: 'file',
      path: parsed.path,
      ...(parsed.startLine === undefined ? {} : { startLine: parsed.startLine }),
      ...(parsed.endLine === undefined ? {} : { endLine: parsed.endLine }),
      lineCount: file.lineCount,
    }
  }
  return undefined
}

export type MappingEvidenceShow = Omit<MappingEvidenceRecord, 'digest' | 'side'>

/** Match a stored record to live file/node facts; fail closed when no live source is available. */
export function verifyMappingEvidenceRecordLive(
  record: MappingEvidenceRecord,
  context: GroundingContext,
): boolean {
  if (!verifyMappingEvidenceRecord(record)) return false
  if (!context.hasRealRoots && !context.hasGraph) return false
  const live = groundLivePointer(record.pointer, context, record.repository)
  if (live === undefined) return false
  if (live.kind !== record.kind) return false
  if (live.repository !== record.repository) return false
  if (live.path !== record.path) return false
  if (live.startLine !== record.startLine || live.endLine !== record.endLine) return false
  if (
    record.lineCount !== undefined &&
    live.lineCount !== undefined &&
    live.lineCount !== record.lineCount
  ) {
    return false
  }
  if (
    record.kind === 'file' &&
    (live.lineCount === undefined || live.lineCount !== record.lineCount)
  ) {
    return false
  }
  return true
}

/** Why persisted mapping evidence on an item is not trusted, or undefined when every entry checks. */
export function mappingEvidenceIntegrityIssue(
  mappingEvidence: readonly MappingEvidenceEntry[] | undefined,
  context: GroundingContext,
): string | undefined {
  for (const entry of mappingEvidence ?? []) {
    if (typeof entry === 'string') {
      return `mapping evidence entry "${entry}" is an unvalidated string`
    }
    if (!verifyMappingEvidenceRecord(entry)) {
      return `mapping evidence record for ${entry.pointer} has an invalid digest`
    }
    if (!context.hasRealRoots && !context.hasGraph) {
      return `mapping evidence record for ${entry.pointer} cannot be verified because live source/target repository files and graph are unavailable`
    }
    if (!verifyMappingEvidenceRecordLive(entry, context)) {
      return `mapping evidence record for ${entry.pointer} does not match live source or target files or graph nodes`
    }
  }
  return undefined
}

/** Whether one inapplicability pointer is grounded by a live source or trusted record. */
export function approvalEvidenceAvailable(
  pointer: string,
  mappingEvidence: readonly MappingEvidenceEntry[] | undefined,
  context: GroundingContext,
): boolean {
  if (groundLivePointer(pointer, context) !== undefined) return true
  for (const entry of mappingEvidence ?? []) {
    if (typeof entry === 'string') continue
    if (entry.pointer !== pointer.trim()) continue
    if (verifyMappingEvidenceRecordLive(entry, context)) return true
  }
  return false
}
