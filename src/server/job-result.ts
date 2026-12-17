import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { JobRecord, JobSlice } from '../core/jobs/store.ts'
import type { Workspace } from '../core/workspace/config.ts'

/** How big a proposal file the result route will read. */
const MAX_PROPOSAL_BYTES = 5_000_000
/** A safe path segment for one proposal directory or file stem. */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

const PROPOSAL_KIND_BY_TASK: Record<string, string> = {
  ontology: 'ontology',
  mining: 'feature',
  mapping: 'ports_to',
  advisor: 'advisor',
  'criteria-draft': 'criteria',
}

export interface JobResultProposal {
  sliceKey: string
  /** `<run id>/<proposal id>` when the proposal pointer resolves, else null. */
  key: string | null
  runId: string | null
  proposalId: string
  kind: string | null
  available: boolean
  proposal: unknown | null
}

/** The structured result document GET /api/jobs/:id/result answers with. */
export interface JobResultView {
  schemaVersion: 1
  jobId: string
  name: string
  type: string
  state: JobRecord['state']
  task: string | null
  runId: string | null
  parentJobId: string | null
  runner: string | null
  model: string | null
  startedBy: string
  createdAt: string
  startedAt: string | null
  endedAt: string | null
  done: number
  total: number | null
  phase: string | null
  failedSlices: string[]
  error: JobRecord['error']
  preserved: string | null
  slices: JobSlice[]
  proposals: JobResultProposal[]
}

export function isTerminalJobState(state: JobRecord['state']): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'partial' || state === 'cancelled'
}

/** Whether a job has a settled result document to open. */
export function jobHasResult(job: JobRecord): boolean {
  return job.type === 'swarm' && job.slices.length > 0 && isTerminalJobState(job.state)
}

function safeSegment(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  if (!SAFE_SEGMENT.test(value)) return null
  if (value === '.' || value === '..' || value.includes('..')) return null
  return value
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('..')
}

function readConfinedProposal(
  workspace: Workspace,
  kind: string,
  runId: string,
  proposalId: string,
): { proposal: unknown; available: boolean } {
  const proposalsRoot = resolve(workspace.cacheDir, 'proposals')
  if (!existsSync(proposalsRoot)) return { proposal: null, available: false }
  const candidate = resolve(proposalsRoot, kind, runId, `${proposalId}.json`)
  if (!inside(proposalsRoot, candidate)) return { proposal: null, available: false }
  let realRoot: string
  try {
    realRoot = realpathSync(proposalsRoot)
  } catch {
    return { proposal: null, available: false }
  }
  let realCandidate: string
  try {
    realCandidate = realpathSync(candidate)
  } catch {
    return { proposal: null, available: false }
  }
  if (!inside(realRoot, realCandidate)) return { proposal: null, available: false }
  let stats: ReturnType<typeof statSync>
  try {
    stats = statSync(realCandidate)
  } catch {
    return { proposal: null, available: false }
  }
  if (!stats.isFile() || stats.size > MAX_PROPOSAL_BYTES) {
    return { proposal: null, available: false }
  }
  const parsed: unknown = JSON.parse(readFileSync(realCandidate, 'utf8'))
  return { proposal: parsed, available: true }
}

function proposalKindOf(job: JobRecord, slice: JobSlice): string | null {
  const task = job.task ?? slice.key.split(':')[0] ?? null
  if (task === null) return null
  return PROPOSAL_KIND_BY_TASK[task] ?? null
}

/**
 * Build the safe result document for a settled swarm job: the job's own
 * stored fields (already sanitized of bundles, answers, environment and
 * credentials), its canonical slices, and each slice's proposal read through
 * a confined, validated path under `<cache>/proposals/<kind>/<run id>/`.
 * No request supplies a path and no filesystem path is returned.
 */
export function buildJobResult(job: JobRecord, workspace: Workspace): JobResultView {
  const proposals: JobResultProposal[] = []
  const ordered = [...job.slices].sort((left, right) => left.index - right.index)
  for (const slice of ordered) {
    if (slice.proposalId === null) continue
    const kind = proposalKindOf(job, slice)
    const runId = safeSegment(slice.originRunId ?? job.runId)
    const proposalId = safeSegment(slice.proposalId)
    const safeKind = kind === null ? null : safeSegment(kind)
    if (runId === null || proposalId === null || safeKind === null) {
      proposals.push({
        sliceKey: slice.key,
        key: null,
        runId: null,
        proposalId: slice.proposalId,
        kind,
        available: false,
        proposal: null,
      })
      continue
    }
    let found: { proposal: unknown; available: boolean }
    try {
      found = readConfinedProposal(workspace, safeKind, runId, proposalId)
    } catch {
      found = { proposal: null, available: false }
    }
    proposals.push({
      sliceKey: slice.key,
      key: found.available ? `${runId}/${proposalId}` : null,
      runId,
      proposalId,
      kind: safeKind,
      available: found.available,
      proposal: found.proposal,
    })
  }
  return {
    schemaVersion: 1,
    jobId: job.id,
    name: job.name,
    type: job.type,
    state: job.state,
    task: job.task,
    runId: job.runId,
    parentJobId: job.parentJobId,
    runner: job.runner,
    model: job.model,
    startedBy: job.startedBy,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    done: job.done,
    total: job.total,
    phase: job.phase,
    failedSlices: [...job.failedSlices],
    error: job.error,
    preserved: job.preserved,
    slices: ordered,
    proposals,
  }
}
