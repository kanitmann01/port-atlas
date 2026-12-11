import { z } from 'zod'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { parseMarkers, type TicketRecord, ticketRecordSchema } from './tickets.ts'

/** The page size of the issues endpoint (its maximum). */
export const ISSUES_PER_PAGE = 100

/** One repository path segment: letters, digits, dot, underscore or hyphen. */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** An ISO 8601 UTC timestamp, the only shape a watermark may be sent as. */
const SINCE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
/** What may ride in an argv: no double quote, no percent sign, no control character. */
const SAFE_ARGUMENT = /^[A-Za-z0-9._~+/=:-]+$/

export interface IssuesRequest {
  owner: string
  name: string
  /** The page to read; 1 (the default) is not spelled in the URL. */
  page?: number | undefined
  /** Only records updated at or after this time (GitHub's `since` is inclusive). */
  since?: string | undefined
  /** The first page's ETag, sent as If-None-Match when it can be passed safely. */
  etag?: string | undefined
  /** Ask gh to print the response headers too (the first page, for its ETag). */
  headers?: boolean | undefined
}

/** One read of the issues endpoint, as argv for `gh` plus what it asked for. */
export interface GhRequest {
  args: string[]
  headers: boolean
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

  const args = ['api']
  if (request.headers === true) args.push('--include')
  if (request.etag !== undefined && SAFE_ARGUMENT.test(request.etag)) {
    args.push('-H', `If-None-Match: ${request.etag}`)
  }
  args.push(`repos/${owner}/${name}/issues?${parameters.join('&')}`)
  return { args, headers: request.headers === true }
}

/**
 * One record of the issues endpoint, as the REST API sends it. Only the
 * fields the cache keeps are read; the rest is ignored.
 */
export const githubIssueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(['open', 'closed']),
  state_reason: z.enum(['completed', 'not_planned']).nullish(),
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
