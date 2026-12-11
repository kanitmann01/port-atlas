import { z } from 'zod'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { ExecutableNotFoundError, runCommand } from '../core/exec/exec.ts'
import { parseMarkers, type TicketRecord, ticketRecordSchema } from './tickets.ts'

/** The page size of the issues endpoint (its maximum). */
export const ISSUES_PER_PAGE = 100

/** One repository path segment: letters, digits, dot, underscore or hyphen. */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** An ISO 8601 UTC timestamp, the only shape a watermark may be sent as. */
const SINCE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

export interface IssuesRequest {
  owner: string
  name: string
  /** The page to read; 1 (the default) is not spelled in the URL. */
  page?: number | undefined
  /** Only records updated at or after this time (GitHub's `since` is inclusive). */
  since?: string | undefined
  /** The first page's ETag, sent as If-None-Match. */
  etag?: string | undefined
  /** Ask gh to print the response headers too (the first page, for its ETag). */
  headers?: boolean | undefined
  /** Include the If-None-Match header; false retries a request the tool refused. */
  conditional?: boolean | undefined
}

/** One read of the issues endpoint, as argv for `gh` plus what it asked for. */
export interface GhRequest {
  args: string[]
  headers: boolean
  /** The argv carries an If-None-Match header. */
  conditional: boolean
}

function requestError(
  message: string,
  why: string,
  code: string = ATLAS_CODES.syncFailed,
): AtlasError {
  return new AtlasError({
    code,
    message,
    why,
    fix: 'Check the workspace configuration and run atlas init again',
  })
}

/**
 * The only way this module builds a gh request, and it can only build reads:
 * `gh api` with a GET path under `repos/<owner>/<name>/issues`, its query
 * parameters and, at most, an If-None-Match header.
 */
export function buildIssuesRequest(request: IssuesRequest): GhRequest {
  const { owner, name } = request
  if (!SAFE_SEGMENT.test(owner) || !SAFE_SEGMENT.test(name)) {
    throw requestError(
      'The GitHub repository of the workspace is not a valid owner/name',
      `${JSON.stringify(owner)}/${JSON.stringify(name)} is not two plain path segments`,
      ATLAS_CODES.configInvalid,
    )
  }
  const page = request.page ?? 1
  if (!Number.isInteger(page) || page < 1) {
    throw requestError('The sync page number is not a positive integer', String(page))
  }
  const parameters = ['state=all', `per_page=${ISSUES_PER_PAGE}`]
  if (page > 1) parameters.push(`page=${page}`)
  if (request.since !== undefined) {
    if (!SINCE_PATTERN.test(request.since) || Number.isNaN(Date.parse(request.since))) {
      throw requestError(
        'The sync watermark is not an ISO 8601 UTC timestamp',
        JSON.stringify(request.since),
      )
    }
    parameters.push(`since=${request.since}`)
  }

  const conditional = request.etag !== undefined && request.conditional !== false
  const args = ['api']
  if (request.headers === true) args.push('--include')
  if (conditional) args.push('-H', `If-None-Match: ${request.etag}`)
  args.push(`repos/${owner}/${name}/issues?${parameters.join('&')}`)
  return { args, headers: request.headers === true, conditional }
}

/**
 * One record of the issues endpoint, as the REST API sends it. Only the
 * fields the cache keeps are read; the rest is ignored.
 */
export const githubIssueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(['open', 'closed']),
  // An open vocabulary: GitHub sends completed, not_planned, reopened, and
  // may add more, so one unknown value must not fail the whole page.
  state_reason: z.string().nullish(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
  body: z.string().nullish(),
  html_url: z.string().min(1),
  created_at: z.iso.datetime({ offset: true }),
  updated_at: z.iso.datetime({ offset: true }),
  closed_at: z.iso.datetime({ offset: true }).nullish(),
  pull_request: z.object({ merged_at: z.iso.datetime({ offset: true }).nullish() }).nullish(),
})
export type GithubIssue = z.infer<typeof githubIssueSchema>

/** A page is an array of records; every page is validated before it is stored. */
export const githubIssuesPageSchema = z.array(githubIssueSchema)

/** What one gh call answered: the HTTP status, the ETag and the body. */
export interface GhResponse {
  status: number
  etag: string | null
  body: string
}

/** The process boundary: a real gh, or a stub in tests. */
export interface GhClient {
  request(request: GhRequest): Promise<GhResponse>
}

export interface GhClientOptions {
  env?: NodeJS.ProcessEnv | undefined
}

interface IncludedOutput {
  status: number
  etag: string | null
  body: string
}

/**
 * Read the output of `gh api --include`: a status line, header lines, a blank
 * line, then the body. Without a blank line there is no body (a 304).
 */
function parseIncludedOutput(stdout: string): IncludedOutput {
  const separator = /\r?\n\r?\n/.exec(stdout)
  const head = separator === null ? stdout : stdout.slice(0, separator.index)
  const body = separator === null ? '' : stdout.slice(separator.index + separator[0].length)
  const lines = head.split(/\r?\n/)
  const statusMatch = /^HTTP\/[\d.]+\s+(\d{3})/.exec(lines[0] ?? '')
  const status = statusMatch?.[1] === undefined ? 200 : Number(statusMatch[1])
  let etag: string | null = null
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':')
    if (colon === -1) continue
    if (line.slice(0, colon).trim().toLowerCase() === 'etag') {
      etag = line.slice(colon + 1).trim()
    }
  }
  return { status, etag, body }
}

/** A non-zero gh exit as the coded error the CLI prints. */
function ghFailure(code: number, stderr: string, stdout: string): AtlasError {
  const detail = stderr.trim() === '' ? stdout.trim() : stderr.trim()
  const authLike = /HTTP (401|403|404)|Bad credentials|authentication|not logged|auth login/i.test(
    detail,
  )
  if (authLike) {
    return new AtlasError({
      code: ATLAS_CODES.ghAuth,
      message: 'gh could not read the repository',
      why:
        `${detail === '' ? `gh exited with code ${code}` : detail}. ` +
        'Either the gh account has no access to the repository, or the repository is misspelled or was renamed',
      fix: 'Check the GitHub owner and name in atlas.config.json, and run gh auth status (or gh auth login), then atlas sync again',
    })
  }
  return new AtlasError({
    code: ATLAS_CODES.syncFailed,
    message: 'Reading the tickets from GitHub failed',
    why: detail === '' ? `gh exited with code ${code}` : detail,
    fix: 'Check the network and that gh works by hand, then atlas sync again',
  })
}

/**
 * The gh CLI over the process helper. Only reads go through it: the request
 * builder is the single source of argv, and nothing here adds a flag.
 */
export function createGhClient(options: GhClientOptions = {}): GhClient {
  return {
    async request(request) {
      let result: { code: number; stdout: string; stderr: string }
      try {
        result = await runCommand('gh', request.args, { env: options.env })
      } catch (error) {
        if (error instanceof ExecutableNotFoundError) {
          throw new AtlasError({
            code: ATLAS_CODES.ghMissing,
            message: 'The GitHub CLI (gh) is not installed',
            why: 'gh was not found on PATH (PATHEXT included)',
            fix: 'Install it from https://cli.github.com, run gh auth login, then atlas sync again',
          })
        }
        throw error
      }
      // gh prints the headers of a 304 but still exits 1 ("gh: HTTP 304"):
      // a not-modified answer is the conditional request working, not a failure.
      const included = request.headers ? parseIncludedOutput(result.stdout) : null
      if (result.code !== 0) {
        if (included?.status === 304) return included
        throw ghFailure(result.code, result.stderr, result.stdout)
      }
      return included ?? { status: 200, etag: null, body: result.stdout }
    },
  }
}

/** GitHub JSON to the stored record: issues and pull requests share the shape. */
export function mapGithubIssue(raw: GithubIssue, fetchedAt: string): TicketRecord {
  const kind = raw.pull_request == null ? 'issue' : 'pr'
  const mergedAt = raw.pull_request?.merged_at ?? undefined
  const state = raw.state === 'open' ? 'open' : mergedAt === undefined ? 'closed' : 'merged'
  const body = raw.body ?? ''
  return ticketRecordSchema.parse({
    number: raw.number,
    kind,
    title: raw.title,
    state,
    ...(raw.state_reason == null ? {} : { stateReason: raw.state_reason }),
    labels: raw.labels.map((label) => (typeof label === 'string' ? label : label.name)),
    body,
    url: raw.html_url,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    ...(raw.closed_at == null ? {} : { closedAt: raw.closed_at }),
    ...(mergedAt === undefined ? {} : { mergedAt }),
    itemIds: parseMarkers(body),
    fetchedAt,
  })
}
