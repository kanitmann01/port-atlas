import type { JobState, TicketTab } from '../api/types.ts'
import { CAPABILITIES_TIER, MAP_TIER_LABELS } from '../screens/port-map-view.ts'
import { DESTINATION_IDS, type DestinationId } from './destination-ids.ts'

/**
 * The URL view state (ticket 21): one query string names the destination and
 * the filters, sort-free order, paging offset and focused record of the
 * screens the palette and search act on. Keys, in serialize order:
 * `view` the destination; `q` a search text (items, tickets, map);
 * `area` the items area filter; `tab` the tickets tab; `state` and
 * `offset` the runs filter and page; `repo`, `kind`, `tier`, `root`,
 * `folder`, `whole`, `dp` the Port map view; `focus` the focused record id
 * (item id, ticket number, job id or node id). No screen the palette or
 * search act on has a sort control today (rows stay in the server-stated
 * order), so no sort key exists: a link restores filters, paging and focus.
 * Parsing validates every known key: an invalid or stale value is dropped
 * with an inline note and the safe default view is shown, never an error
 * page. Unknown keys are ignored and never echoed back.
 */
export const URL_PARAM_KEYS = [
  'q',
  'area',
  'tab',
  'state',
  'offset',
  'repo',
  'kind',
  'tier',
  'root',
  'folder',
  'whole',
  'dp',
  'focus',
] as const

export type UrlParamKey = (typeof URL_PARAM_KEYS)[number]

export type UrlParams = Partial<Record<UrlParamKey, string>>

export interface ParsedUrlState {
  destination: DestinationId
  params: UrlParams
  /** Why a link value fell back, in words for the inline note. */
  notices: string[]
}

const TICKET_TABS: readonly TicketTab[] = ['all', 'open', 'closed', 'not-linked']
const JOB_STATES: readonly JobState[] = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'partial',
  'cancelled',
]
const MAP_ROOTS = ['capabilities', 'all-files'] as const
const MAX_OFFSET = 100_000
const MAX_TEXT = 200
const MAX_TOKEN = 160

function isDestination(value: string): value is DestinationId {
  return (DESTINATION_IDS as readonly string[]).includes(value)
}

function hasControlChars(value: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: detecting control characters to reject them is the point.
  return /[\u0000-\u001f\u007f]/.test(value)
}

/** A short free-text value (search words, folder, query words): length and control characters only. */
function isTextValue(value: string): boolean {
  return value.length <= MAX_TEXT && !hasControlChars(value)
}

/** A single-token value (a record id, an area, a repository or kind name). */
function isTokenValue(value: string): boolean {
  return (
    value.length >= 1 && value.length <= MAX_TOKEN && !/\s/.test(value) && !hasControlChars(value)
  )
}

function isOffsetValue(value: string): boolean {
  if (!/^\d+$/.test(value)) return false
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed <= MAX_OFFSET
}

/** Whether a value is acceptable for its key, per the table in the header. */
export function isValidUrlParam(key: UrlParamKey, value: string): boolean {
  switch (key) {
    case 'tab':
      return (TICKET_TABS as readonly string[]).includes(value)
    case 'state':
      return value === 'all' || (JOB_STATES as readonly string[]).includes(value)
    case 'offset':
      return isOffsetValue(value)
    case 'tier':
      return value === CAPABILITIES_TIER || MAP_TIER_LABELS[value] !== undefined
    case 'root':
      return (MAP_ROOTS as readonly string[]).includes(value)
    case 'whole':
    case 'dp':
      return value === '1'
    case 'q':
      return isTextValue(value)
    case 'focus':
    case 'area':
    case 'repo':
    case 'kind':
      return isTokenValue(value)
    case 'folder':
      return value.length <= MAX_TOKEN && !hasControlChars(value)
  }
}

/** The fallback sentence for one dropped link value. */
function dropNotice(key: string, value: string): string {
  const shown = value.length > 40 ? `${value.slice(0, 40)}...` : value
  return `The link asked for ${key} \u201c${shown}\u201d, which is not valid here, so that part was left at its default.`
}

/**
 * Parse a query string into a destination, validated params and fallback
 * notes. A missing or invalid `view` lands on Overview (invalid named in
 * the note); every other bad value drops alone, so one stale key never
 * loses the rest of the view.
 */
export function parseUrlState(search: string): ParsedUrlState {
  const raw = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  const notices: string[] = []
  let destination: DestinationId = 'overview'
  const view = raw.get('view')
  if (view !== null && view !== '') {
    if (isDestination(view)) destination = view
    else notices.push(dropNotice('view', view))
  }
  const params: UrlParams = {}
  for (const key of URL_PARAM_KEYS) {
    const value = raw.get(key)
    if (value === null || value === '') continue
    if (isValidUrlParam(key, value)) params[key] = value
    else notices.push(dropNotice(key, value))
  }
  return { destination, params, notices }
}

/** The query string for a destination and its params, `view` first, fixed key order. */
export function urlSearchString(destination: DestinationId, params: UrlParams): string {
  const out = new URLSearchParams()
  out.set('view', destination)
  for (const key of URL_PARAM_KEYS) {
    const value = params[key]
    if (value !== undefined && value !== '') out.set(key, value)
  }
  return `?${out.toString()}`
}

/** Apply a patch to params: a null or empty value removes the key. */
export function patchUrlParams(
  current: UrlParams,
  patch: Partial<Record<UrlParamKey, string | null>>,
): UrlParams {
  const next: UrlParams = { ...current }
  for (const key of URL_PARAM_KEYS) {
    if (!(key in patch)) continue
    const value = patch[key]
    if (value === null || value === undefined || value === '') delete next[key]
    else next[key] = value
  }
  return next
}
