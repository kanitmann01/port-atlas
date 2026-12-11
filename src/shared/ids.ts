import { z } from 'zod'
import { REPOSITORY_NAMES, SOURCE_REPOSITORY, TARGET_REPOSITORY } from './repos.ts'

/** The two codebases the graph covers. */
export const REPOS = REPOSITORY_NAMES
export const repoSchema = z.enum(REPOS)
export type Repo = z.infer<typeof repoSchema>

/**
 * What a node id points at: one of the repos, shared evidence, or a
 * feature/port item. `item` ids identify port items and never graph nodes.
 */
export const NODE_ID_SOURCES = [SOURCE_REPOSITORY, TARGET_REPOSITORY, 'shared', 'item'] as const
export type NodeIdSource = (typeof NODE_ID_SOURCES)[number]

/** Feature and port item ids: `F-` plus at least three digits (`F-012`). */
export const ITEM_ID_PATTERN = /^F-\d{3,}$/
export const itemIdSchema = z.string().regex(ITEM_ID_PATTERN, 'Item ids look like F-012')

/**
 * The local half of a structural or evidence id: a kind identifier, a slash,
 * then a non-empty key. The key may itself contain slashes and colons, as in
 * `IpcChannel/ask:start`.
 */
const LOCAL_NODE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]*\/\S+$/

export interface ParsedNodeId {
  repo: NodeIdSource
  local: string
}

function isNodeIdSource(value: string): value is NodeIdSource {
  return (NODE_ID_SOURCES as readonly string[]).includes(value)
}

/**
 * Parse `<repo>:<Kind>/<key>` (structural or evidence) or `F-012` (item).
 * Returns null for anything else; `nodeIdSchema` is the zod wrapper.
 */
export function parseNodeId(id: string): ParsedNodeId | null {
  if (ITEM_ID_PATTERN.test(id)) return { repo: 'item', local: id }
  const colon = id.indexOf(':')
  if (colon <= 0) return null
  const repo = id.slice(0, colon)
  const local = id.slice(colon + 1)
  if (!isNodeIdSource(repo) || repo === 'item') return null
  if (!LOCAL_NODE_ID_PATTERN.test(local)) return null
  return { repo, local }
}

export function isNodeId(id: string): boolean {
  return parseNodeId(id) !== null
}

export const nodeIdSchema = z
  .string()
  .refine(isNodeId, 'Node ids look like nexuus-bot:IpcChannel/ask:start, shared:Doc/adr-1 or F-012')

/**
 * A File node's id (D4): the repository, the File kind and the path relative
 * to the export root, with runs of whitespace as underscores because the id
 * grammar allows none. The substrate maps File nodes the same way, so an
 * extractor can name a file's node without seeing the substrate's graph.
 */
export function fileNodeId(repo: NodeIdSource, path: string): string {
  return `${repo}:File/${path.replace(/\s+/g, '_')}`
}

/** Node ids that may appear on graph nodes: everything except item ids. */
export const graphNodeIdSchema = z.string().refine((id) => {
  const parsed = parseNodeId(id)
  return parsed !== null && parsed.repo !== 'item'
}, 'Graph node ids look like nexuus-bot:IpcChannel/ask:start or shared:Doc/adr-1')
