import type { Workspace } from '../core/workspace/config.ts'
import type { BuildSummary, ImportRequest } from '../extract/build.ts'
import { type ParsedArgs, UsageError } from './args.ts'
import { cell, shortCommit } from './render.ts'

/** The import's value flags; both may repeat, once per repository. */
export const IMPORT_VALUE_FLAGS = ['import', 'import-commit'] as const

/** Split `<repository>=<value>`; both halves must be non-empty. */
function repositoryFlag(flag: string, value: string): { repository: string; value: string } {
  const equals = value.indexOf('=')
  const repository = equals === -1 ? '' : value.slice(0, equals)
  const rest = equals === -1 ? '' : value.slice(equals + 1)
  if (repository === '' || rest === '') {
    throw new UsageError(`Flag --${flag} needs <repository>=<value>, got "${value}"`)
  }
  return { repository, value: rest }
}

/**
 * Collect --import and --import-commit: at most one of each per repository,
 * every import with its commit, every named repository configured here.
 * Checked before anything is built.
 */
export function importRequests(parsed: ParsedArgs, workspace: Workspace): ImportRequest[] {
  const paths = parsed.repeated.get('import') ?? []
  const commits = parsed.repeated.get('import-commit') ?? []
  if (paths.length === 0 && commits.length === 0) return []
  const configured: string[] = workspace.config.repositories.map((repository) => repository.name)
  const byRepository = new Map<string, { path?: string; commit?: string }>()
  const entry = (repository: string): { path?: string; commit?: string } => {
    if (!configured.includes(repository)) {
      throw new UsageError(`Repository ${repository} is not configured in this workspace`, {
        why: `Configured repositories: ${configured.join(', ')}`,
        fix: 'Use a configured repository name with --import and --import-commit, or run atlas init first',
        preserved: 'nothing was built: the previous build, if any, is unchanged',
      })
    }
    const existing = byRepository.get(repository)
    if (existing !== undefined) return existing
    const created: { path?: string; commit?: string } = {}
    byRepository.set(repository, created)
    return created
  }
  for (const value of paths) {
    const { repository, value: path } = repositoryFlag('import', value)
    const target = entry(repository)
    if (target.path !== undefined) throw new UsageError(`--import appears twice for ${repository}`)
    target.path = path
  }
  for (const value of commits) {
    const { repository, value: commit } = repositoryFlag('import-commit', value)
    const target = entry(repository)
    if (target.commit !== undefined) {
      throw new UsageError(`--import-commit appears twice for ${repository}`)
    }
    target.commit = commit
  }
  const requests: ImportRequest[] = []
  for (const [repository, target] of byRepository) {
    if (target.path === undefined) {
      throw new UsageError(`--import-commit for ${repository} has no --import`)
    }
    if (target.commit === undefined) {
      throw new UsageError(
        `--import for ${repository} needs --import-commit ${repository}=<commit>`,
      )
    }
    requests.push({ repository, path: target.path, commit: target.commit })
  }
  return requests.sort((a, b) => a.repository.localeCompare(b.repository))
}

/** One text line per import: the file, both commits and what it added. */
export function importLines(summary: BuildSummary): string[] {
  return summary.imports.map(
    (imported) =>
      `import     ${cell(imported.repository, 14)} ${imported.path}  at ${shortCommit(imported.commit)} added to ${shortCommit(imported.addedToCommit)}  ` +
      `${imported.nodes} nodes, ${imported.edges} edges ` +
      `(${imported.proposedNodes}/${imported.proposedEdges} proposed)`,
  )
}

/** One notice about an import, decided once and rendered as text and as JSON. */
interface ImportNotice {
  /** The JSON form. */
  what: string
  count: number
  ids: string[]
  /** The text form, printed after `warning    `. */
  text: string
}

/**
 * Every import notice of a build, in one order. The conditions live here only;
 * the text output prints `text` and the JSON payload keeps `what`, `count` and
 * `ids`, so the two renderers cannot drift apart. Import notices stay apart
 * from the extractor warnings in `warnings`, whose shape is unchanged.
 */
function importNotices(summary: BuildSummary): ImportNotice[] {
  const notices: ImportNotice[] = []
  for (const imported of summary.imports) {
    const repo = imported.repository
    if (imported.hyperedges > 0) {
      notices.push({
        what: `import ${repo}: hyperedges have no binary edge form`,
        count: imported.hyperedges,
        ids: imported.hyperedgeIds,
        text: `import ${repo}: ${imported.hyperedges} hyperedge${imported.hyperedges === 1 ? '' : 's'} skipped (n-ary records have no binary edge form)`,
      })
    }
    const skipped = imported.skippedNodes + imported.skippedEdges
    if (skipped > 0) {
      notices.push({
        what: `import ${repo}: records skipped because the same id mapped twice`,
        count: skipped,
        ids: imported.skippedIds,
        text: `import ${repo}: ${imported.skippedNodes} node(s) and ${imported.skippedEdges} edge(s) skipped (the same id mapped twice)`,
      })
    }
    const displaced = imported.merge.nodes.displaced + imported.merge.edges.displaced
    if (displaced > 0) {
      const nodes = imported.merge.nodes
      const edges = imported.merge.edges
      notices.push({
        what: `import ${repo}: records already in the build kept their code-only record`,
        count: displaced,
        ids: imported.displacedIds,
        text:
          `import ${repo}: kept ${nodes.kept}/${edges.kept} nodes/edges, merged ${nodes.merged}/${edges.merged} ` +
          `(base kept ${nodes.displaced}/${edges.displaced}, import replaced ${nodes.replaced}/${edges.replaced})`,
      })
    }
    const replaced = imported.merge.nodes.replaced + imported.merge.edges.replaced
    if (replaced > 0) {
      notices.push({
        what: `import ${repo}: parsed import records replaced a base proposal`,
        count: replaced,
        ids: imported.replacedIds,
        text: `import ${repo}: ${replaced} parsed import record(s) replaced a proposal`,
      })
    }
  }
  return notices
}

/** The text forms of the import notices, printed after `warning    `. */
export function importWarningTexts(summary: BuildSummary): string[] {
  return importNotices(summary).map((notice) => notice.text)
}

/** The import fields of the build JSON, absent when there is nothing to say. */
export function importJsonFields(summary: BuildSummary): {
  imports?: BuildSummary['imports']
  importWarnings?: Array<{ what: string; count: number; ids: string[] }>
} {
  const warnings = importNotices(summary).map(({ what, count, ids }) => ({ what, count, ids }))
  return {
    ...(summary.imports.length === 0 ? {} : { imports: summary.imports }),
    ...(warnings.length === 0 ? {} : { importWarnings: warnings }),
  }
}

/** The status note beside a repository's counts: code-only and imported. */
export function importCountNote(repository: {
  nodes: number
  edges: number
  importedNodes: number
  importedEdges: number
}): string {
  if (repository.importedNodes === 0 && repository.importedEdges === 0) return ''
  const code = `${repository.nodes - repository.importedNodes}/${repository.edges - repository.importedEdges}`
  const imported = `${repository.importedNodes}/${repository.importedEdges}`
  return `(code ${code}, imported ${imported}) `
}
