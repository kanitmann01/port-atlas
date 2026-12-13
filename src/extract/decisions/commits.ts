import type { Edge, Node } from '../../shared/contracts.ts'
import type { Repo } from '../../shared/ids.ts'
import { SOURCE_REPOSITORY, TARGET_REPOSITORY } from '../../shared/repos.ts'
import type { ExtractorInput, ExtractorIssue, GitCapability } from '../extractor.ts'
import { DECISIONS_DOC } from './common.ts'
import type { DecisionsSummary } from './summary.ts'
import type { ExportTree } from './tree.ts'
import { fileNodeId } from './tree.ts'

interface CommitSource {
  repo: Repo
  files: readonly string[]
  git: GitCapability
}

/** The repositories a cited commit may belong to, target first. */
function commitSources(
  input: ExtractorInput,
  targetTree: ExportTree,
  sourceTree: ExportTree | null,
): CommitSource[] {
  const sourceName = input.sourceName ?? SOURCE_REPOSITORY
  const targetName = input.targetName ?? TARGET_REPOSITORY
  const sources: CommitSource[] = []
  const targetGit = input.git?.[targetName]
  if (targetGit !== undefined) {
    sources.push({ repo: targetName, files: targetTree.files, git: targetGit })
  }
  const sourceGit = input.git?.[sourceName]
  if (sourceGit !== undefined && sourceTree !== null) {
    sources.push({ repo: sourceName, files: sourceTree.files, git: sourceGit })
  }
  return sources
}

async function resolveCommitRef(
  ref: string,
  sources: readonly CommitSource[],
): Promise<{ sha: string; source: CommitSource } | null> {
  for (const source of sources) {
    const sha = await source.git.resolveCommit(ref)
    if (sha !== null) return { sha, source }
  }
  return null
}

interface CommitTarget {
  decision: Node
  repo: Repo
  commits: string[]
}

interface ResolvedCommit {
  sha: string
  source: CommitSource
}

function commitRefsOf(decision: Node): string[] {
  const refs = decision.props.commits
  if (!Array.isArray(refs)) return []
  return refs.filter((ref): ref is string => typeof ref === 'string')
}

function recordCommitIssue(decision: Node, message: string, issues: ExtractorIssue[]): void {
  issues.push({ path: DECISIONS_DOC, line: decision.line ?? 1, message })
}

/**
 * `decided_by` from each file a decision's cited commits touched to that
 * decision. Commit ids are resolved and expanded through the read-only git
 * capability; a file the commit touched but the export no longer has is an
 * issue, never an edge.
 */
export async function commitEdges(
  decisions: readonly Node[],
  input: ExtractorInput,
  targetTree: ExportTree,
  sourceTree: ExportTree | null,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
): Promise<Edge[]> {
  const sources = commitSources(input, targetTree, sourceTree)
  if (sources.length === 0) return []
  const names = sources.map((source) => source.repo)
  const clones = `the local ${names.length === 1 ? 'clone' : 'clones'} of ${names.join(' and ')}`
  const unresolved = new Set<string>()
  const perFile = new Map<string, CommitTarget>()
  for (const decision of decisions) {
    for (const ref of commitRefsOf(decision)) {
      const resolved = await resolveCommitRef(ref, sources)
      if (resolved === null) {
        recordCommitIssue(
          decision,
          `Unresolved commit id: ${ref} (not found in ${clones}; it may exist on GitHub)`,
          issues,
        )
        summary.unresolvedCommits += 1
        unresolved.add(ref)
        continue
      }
      summary.resolvedCommits += 1
      for (const path of await touchedFiles(resolved, decision, issues, summary)) {
        addTouchedFile(perFile, path, decision, resolved)
      }
    }
  }
  // Mentions and distinct ids are different facts: one id cited twice is two
  // mentions but one id.
  summary.unresolvedCommitIds = unresolved.size
  return commitEdgeList(perFile, issues, summary)
}

/** Files a resolved commit touched that the export still has. */
async function touchedFiles(
  resolved: ResolvedCommit,
  decision: Node,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
): Promise<string[]> {
  let listing: string[]
  try {
    listing = await resolved.source.git.touchedFiles(resolved.sha)
  } catch {
    recordCommitIssue(decision, `Could not list the files of commit ${resolved.sha}`, issues)
    summary.failedCommitListings += 1
    return []
  }
  const known = new Set(resolved.source.files)
  const files: string[] = []
  for (const path of listing) {
    if (!known.has(path)) {
      recordCommitIssue(
        decision,
        `Commit ${resolved.sha} touches ${path}, which is not in the export`,
        issues,
      )
      summary.missingCommitFiles += 1
      continue
    }
    files.push(path)
  }
  return files
}

function addTouchedFile(
  perFile: Map<string, CommitTarget>,
  path: string,
  decision: Node,
  resolved: ResolvedCommit,
): void {
  const key = `${path}\u0000${decision.id}`
  const entry = perFile.get(key)
  if (entry === undefined) {
    perFile.set(key, { decision, repo: resolved.source.repo, commits: [resolved.sha] })
  } else if (!entry.commits.includes(resolved.sha)) {
    entry.commits.push(resolved.sha)
  }
}

function commitEdgeList(
  perFile: Map<string, CommitTarget>,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
): Edge[] {
  const edges: Edge[] = []
  for (const [key, { decision, repo, commits }] of perFile) {
    const file = key.split('\u0000')[0] ?? ''
    const sourceId = fileNodeId(repo, file)
    if (sourceId === null) {
      recordCommitIssue(decision, `File path cannot form a node id: ${file}`, issues)
      summary.invalidFileIds += 1
      continue
    }
    edges.push({
      id: `decided_by|${sourceId}|${decision.id}`,
      source: sourceId,
      target: decision.id,
      relation: 'decided_by',
      props: { citation: `${DECISIONS_DOC}:${decision.line ?? 1}`, commits },
      provenance: 'parsed',
    })
  }
  return edges
}
