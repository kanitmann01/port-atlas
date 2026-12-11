import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { DB_FILE, repositoryByRole, type Workspace } from '../core/workspace/config.ts'
import {
  buildIssuesRequest,
  createGhClient,
  type GhClient,
  type GhResponse,
  type GithubIssue,
  githubIssuesPageSchema,
  ISSUES_PER_PAGE,
  mapGithubIssue,
} from './gh.ts'
import { type TicketCounts, TrackerStore } from './tickets.ts'

export interface SyncOptions {
  workspace: Workspace
  /** Ignore the watermark and read everything again. */
  full?: boolean | undefined
  /** The gh boundary; tests inject a stub. */
  client?: GhClient | undefined
  env?: NodeJS.ProcessEnv | undefined
  /** The clock; tests pin it. */
  now?: (() => Date) | undefined
}

/** What one `atlas sync` did, as the command prints it. */
export interface SyncSummary {
  repository: { owner: string; name: string }
  full: boolean
  /** Requests made to GitHub, one after another. */
  requests: number
  /** Records fetched (the boundary record comes back on every incremental sync). */
  fetched: number
  /** The cache after the sync. */
  tickets: TicketCounts
  linked: number
  watermark: string | null
  /** A conditional request answered 304, so nothing was read. */
  shortCircuited: boolean
  /** The ETag was refused by the tool, so the page was read without it. */
  conditionalSkipped: boolean
  /** Cached tickets deleted because a full read did not return them. */
  removed: number
  /** Problems that did not stop the sync, such as a damaged stored watermark. */
  warnings: string[]
  durationMs: number
}

/** The sync section of `atlas status`; null when the repository was never synced. */
export interface SyncStatus {
  lastSyncAt: string
  ageMs: number
  watermark: string | null
  tickets: TicketCounts
  linked: number
}

/** The repository whose tickets are synced: the target's GitHub repository. */
export function repositoryKey(workspace: Workspace): string {
  const target = repositoryByRole(workspace.config, 'target')
  return `${target.github.owner}/${target.github.name}`
}

/** Open the workspace database for the tracker, creating the cache folder first. */
export function openTrackerStore(workspace: Workspace): TrackerStore {
  const path = join(workspace.cacheDir, DB_FILE)
  mkdirSync(workspace.cacheDir, { recursive: true })
  try {
    return new TrackerStore(path)
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.storeUnreadable,
      message: 'The ticket database cannot be opened',
      why: error instanceof Error ? error.message : String(error),
      fix: 'Delete the cache folder and run atlas sync again',
      preserved: 'nothing was changed: the existing cache is left in place until you delete it',
    })
  }
}

function issuesText(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ')
}

/** One page of gh JSON, validated as a whole before anything is stored. */
function parsePage(body: string): GithubIssue[] {
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.ghInvalid,
      message: 'GitHub returned something that is not JSON',
      why: error instanceof Error ? error.message : String(error),
      fix: 'Run atlas sync again; if it persists check that gh api works by hand',
    })
  }
  const parsed = githubIssuesPageSchema.safeParse(json)
  if (!parsed.success) {
    throw new AtlasError({
      code: ATLAS_CODES.ghInvalid,
      message: 'GitHub returned an unexpected issue list',
      why: issuesText(parsed.error),
      fix: 'Run atlas sync again; if it persists check that gh api works by hand',
    })
  }
  return parsed.data
}

/** The later of two UTC timestamps, compared as instants, keeping its text. */
function laterOf(current: string | null, candidate: string): string {
  if (current === null) return candidate
  return Date.parse(candidate) > Date.parse(current) ? candidate : current
}

/**
 * How far before the watermark a sync re-reads. A record updated while a
 * sync is reading can end up below another record's updated_at and never be
 * fetched again under a strict watermark; the overlap costs a few records per
 * sync (upserts are idempotent) and closes that gap.
 */
export const SYNC_OVERLAP_MS = 5 * 60 * 1000

/** The `since` sent for a watermark: five minutes earlier, so nothing slips between syncs. */
export function overlapSince(watermark: string): string {
  return new Date(Date.parse(watermark) - SYNC_OVERLAP_MS).toISOString()
}

/**
 * Add what the cache still holds to a failure, so every sync error says what
 * was preserved. The watermark only moves at the end of a successful sync, so
 * a failure leaves it where it was and the next sync reads the gap again.
 */
function cacheFailure(error: unknown, store: TrackerStore, repository: string): AtlasError {
  // The raw watermark, never parsed: a damaged value must not mask the real error.
  const watermark = store.storedWatermark(repository)
  const kept = store.ticketCounts(repository).total
  const preserved = `the ticket cache keeps ${kept} ticket${kept === 1 ? '' : 's'}; the watermark stays at ${watermark ?? 'none'}, so the next sync reads the gap again`
  const base =
    error instanceof AtlasError
      ? error
      : new AtlasError({
          code: ATLAS_CODES.syncFailed,
          message: 'The GitHub sync failed',
          why: error instanceof Error ? error.message : String(error),
          fix: 'Check that gh works by hand, then run atlas sync again',
        })
  if (base.preserved !== undefined) return base
  return new AtlasError({
    code: base.code,
    message: base.message,
    ...(base.why === undefined ? {} : { why: base.why }),
    ...(base.fix === undefined ? {} : { fix: base.fix }),
    preserved,
  })
}

interface PageRun {
  requests: number
  fetched: number
  watermark: string | null
  etag: string | null
  shortCircuited: boolean
  /** The conditional header was refused by the tool and the page was read without it. */
  conditionalSkipped: boolean
  /** Cached tickets deleted because a full read did not return them. */
  removed: number
}

interface ReadPagesOptions {
  client: GhClient
  owner: string
  name: string
  since: string | undefined
  etag: string | undefined
  store: TrackerStore
  repository: string
  fetchedAt: string
  /** A full read: delete cached tickets it did not return. */
  prune: boolean
}

/**
 * Read the issues endpoint page after page, strictly one request at a time.
 * Each page is validated before it is stored, so a bad page stores nothing and
 * a failed page keeps the pages already stored and the watermark they imply.
 * `since` is sent as the watermark minus a short overlap (see overlapSince).
 */
async function readPages(options: ReadPagesOptions): Promise<PageRun> {
  const since = options.since === undefined ? undefined : overlapSince(options.since)
  let page = 1
  let requests = 0
  let fetched = 0
  let watermark: string | null = options.since ?? null
  let etag: string | null = options.etag ?? null
  let shortCircuited = false
  let conditionalSkipped = false
  const seen = new Set<number>()

  while (true) {
    const base = {
      owner: options.owner,
      name: options.name,
      page,
      ...(since === undefined ? {} : { since }),
      ...(page === 1 && options.etag !== undefined ? { etag: options.etag } : {}),
      headers: page === 1,
    }
    let request = buildIssuesRequest(base)
    let response: GhResponse
    try {
      response = await options.client.request(request)
    } catch (error) {
      if (
        !request.conditional ||
        !(error instanceof AtlasError) ||
        error.code !== ATLAS_CODES.toolArgument
      ) {
        throw error
      }
      // A .cmd tool cannot carry the quoted ETag. The conditional request is
      // an optimisation, so the page is read once more without the header.
      conditionalSkipped = true
      request = buildIssuesRequest({ ...base, conditional: false })
      response = await options.client.request(request)
    }
    requests += 1
    if (response.status === 304) {
      shortCircuited = true
      break
    }
    const records = parsePage(response.body)
    if (page === 1 && response.etag !== null) etag = response.etag
    if (records.length > 0) {
      options.store.upsertTickets(
        options.repository,
        records.map((raw) => mapGithubIssue(raw, options.fetchedAt)),
      )
      fetched += records.length
      for (const record of records) {
        seen.add(record.number)
        watermark = laterOf(watermark, record.updated_at)
      }
    }
    if (records.length < ISSUES_PER_PAGE) break
    page += 1
  }
  // Only a complete full read knows what is gone; a 304 or a failure never prunes.
  const removed =
    options.prune && !shortCircuited
      ? options.store.deleteTicketsNotIn(options.repository, [...seen])
      : 0
  return { requests, fetched, watermark, etag, shortCircuited, conditionalSkipped, removed }
}

/**
 * Read the target repository's issues and pull requests through gh, read-only,
 * page after page, one request at a time. The cache is keyed by number and the
 * watermark is the latest updated-at time GitHub returned; the next sync asks
 * for records since it. A failed sync keeps every record it stored and the
 * watermark it had.
 */
export async function syncTickets(options: SyncOptions): Promise<SyncSummary> {
  const started = Date.now()
  const { workspace } = options
  const target = repositoryByRole(workspace.config, 'target')
  const repository = repositoryKey(workspace)
  const client = options.client ?? createGhClient({ env: options.env })
  const at = (options.now ?? (() => new Date()))().toISOString()
  const full = options.full === true
  const store = openTrackerStore(workspace)

  try {
    const warnings: string[] = []
    // --full never reads the stored watermark, valid or not.
    const previous = full ? null : store.syncState(repository)
    if (!full && previous !== null && previous.watermark === null) {
      const raw = store.storedWatermark(repository)
      if (raw !== null) {
        warnings.push(
          `the stored sync watermark ${JSON.stringify(raw)} is not a timestamp, so this sync read from the beginning`,
        )
      }
    }
    const run = await readPages({
      client,
      owner: target.github.owner,
      name: target.github.name,
      since: previous?.watermark ?? undefined,
      etag: previous?.etag ?? undefined,
      store,
      repository,
      fetchedAt: at,
      prune: full,
    })
    store.saveSyncState({ repository, watermark: run.watermark, lastSyncAt: at, etag: run.etag })
    return {
      repository: { owner: target.github.owner, name: target.github.name },
      full,
      requests: run.requests,
      fetched: run.fetched,
      tickets: store.ticketCounts(repository),
      linked: store.linkedCount(repository),
      watermark: run.watermark,
      shortCircuited: run.shortCircuited,
      conditionalSkipped: run.conditionalSkipped,
      removed: run.removed,
      warnings,
      durationMs: Date.now() - started,
    }
  } catch (error) {
    throw cacheFailure(error, store, repository)
  } finally {
    store.close()
  }
}

/**
 * The sync section of `atlas status`: null when the workspace was never
 * synced, else the last sync time with its age, the watermark and the counts.
 */
export function syncStatus(workspace: Workspace, now: Date = new Date()): SyncStatus | null {
  const path = join(workspace.cacheDir, DB_FILE)
  if (!existsSync(path)) return null
  const repository = repositoryKey(workspace)
  const store = openTrackerStore(workspace)
  try {
    const state = store.syncState(repository)
    if (state === null || state.lastSyncAt === null) return null
    return {
      lastSyncAt: state.lastSyncAt,
      ageMs: Math.max(0, now.getTime() - Date.parse(state.lastSyncAt)),
      watermark: state.watermark,
      tickets: store.ticketCounts(repository),
      linked: store.linkedCount(repository),
    }
  } finally {
    store.close()
  }
}

/** A short age for the status line: 42s, 3m, 5h, 2d. */
export function formatAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}
