import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  findChecklistEntryView,
  loadChecklistRecord,
  loadChecklistView,
  tickChecklistEntry,
} from '../core/checklist/store.ts'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { loadPortItems, requirePortItem } from '../core/registry/items.ts'
import { DB_FILE, type Workspace } from '../core/workspace/config.ts'
import { TrackerStore, ticketFactsOf } from '../tracker/tickets.ts'

/**
 * The checklist MCP server (ticket #74, adapted from #24): `atlas mcp`
 * serves these tools over stdio so coding agents read the port and tick
 * work on proof, against the same tracked checklist store the console
 * edits. Reads never write; the only writing tool is
 * `port_checklist_tick`, which enforces the holder, proof-reference and
 * revision rules of the core checklist store. Every description says what
 * the tool returns and when an agent should use it.
 */
export interface AtlasMcpOptions {
  registryDir: string
  /** When given, `port_ticket_show` also reads the synced ticket cache. */
  workspace?: Workspace | undefined
}

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

function textResult(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

function errorResult(error: unknown): ToolResult {
  if (error instanceof AtlasError) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text:
            `${error.code}: ${error.message}` +
            (error.why === undefined ? '' : `\nWhy: ${error.why}`) +
            (error.fix === undefined ? '' : `\nFix: ${error.fix}`) +
            (error.preserved === undefined ? '' : `\nPreserved: ${error.preserved}`),
        },
      ],
    }
  }
  throw error
}

interface TicketShowResult {
  number: number
  /** The synced cache record, when a sync has supplied one. */
  ticket: ReturnType<TrackerStore['getTicket']>
  facts: ReturnType<typeof ticketFactsOf> | null
  /** Items that carry this ticket reference. */
  itemIds: string[]
  /** Checklist entries linked to this ticket. */
  checklistEntryIds: string[]
}

function showTicket(options: AtlasMcpOptions, number: number): TicketShowResult {
  const itemIds = loadPortItems(options.registryDir)
    .filter((item) => item.tickets.some((ticket) => ticket.number === number))
    .map((item) => item.id)
  const checklistEntryIds = loadChecklistRecord(options.registryDir)
    .entries.filter((entry) => entry.ticket?.number === number)
    .map((entry) => entry.id)
  let ticket: TicketShowResult['ticket'] = null
  if (options.workspace !== undefined) {
    const dbPath = join(options.workspace.cacheDir, DB_FILE)
    // Reading the cache must not create it: a read tool writes nothing.
    if (existsSync(dbPath)) {
      const target = options.workspace.config.repositories.find((r) => r.role === 'target')
      if (target !== undefined) {
        const store = new TrackerStore(dbPath)
        try {
          ticket =
            store.getTicket(`${target.github.owner}/${target.github.name}`, number) ??
            store.getTicket(target.name, number)
        } finally {
          store.close()
        }
      }
    }
  }
  if (ticket === null && itemIds.length === 0 && checklistEntryIds.length === 0) {
    throw new AtlasError({
      code: ATLAS_CODES.ticketUnknown,
      message: `No ticket ${number} is known to this workspace`,
      why: 'no port item or checklist entry references it, and the ticket cache holds no synced record for it',
      fix: 'Run atlas sync, or pick a ticket number an item or checklist entry carries',
      preserved: 'nothing was changed',
    })
  }
  return {
    number,
    ticket,
    facts: ticket === null ? null : ticketFactsOf(ticket),
    itemIds,
    checklistEntryIds,
  }
}

/** Build the MCP server over one registry (the in-memory tests' seam). */
export function createAtlasMcpServer(options: AtlasMcpOptions): McpServer {
  const server = new McpServer({ name: 'port-atlas', version: '0.1.0' })

  server.registerTool(
    'port_checklist_list',
    {
      description:
        'Returns every checklist entry in tree order (id, title, parent, item and ticket links, ' +
        'criteria revision, done_when, proof reference, status, rev) plus done-of-total progress. ' +
        'Use it first to see what remains and to find the entry id and revisions a tick needs.',
      inputSchema: {},
    },
    async () => {
      try {
        return textResult(loadChecklistView(options.registryDir))
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  server.registerTool(
    'port_checklist_show',
    {
      description:
        'Returns one checklist entry in full, including its tree depth, the agent holding its ' +
        'item job sheet, the item current criteria revision, and the proof references its item ' +
        'proof record carries. Use it before ticking to confirm the revision and proof to cite.',
      inputSchema: {
        entryId: z
          .string()
          .min(1)
          .describe('The stable checklist entry id, from port_checklist_list'),
      },
    },
    async ({ entryId }) => {
      try {
        const entry = findChecklistEntryView(options.registryDir, entryId)
        if (entry === null) {
          throw new AtlasError({
            code: ATLAS_CODES.checklistEntryUnknown,
            message: `No checklist entry ${entryId}`,
            why: 'the checklist record carries no entry with that id',
            fix: 'Call port_checklist_list and retry with an id it returns',
            preserved: 'nothing was changed',
          })
        }
        return textResult(entry)
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  server.registerTool(
    'port_item_show',
    {
      description:
        'Returns one port item in full: links, tickets, acceptance criteria and its proof record ' +
        '(behaviour checks, tier conformance, exceptions, leanness, owner confirmation). Use it to ' +
        'read the proof references a checklist tick may cite and what done requires.',
      inputSchema: {
        itemId: z.string().min(1).describe('The port item id, for example F-001'),
      },
    },
    async ({ itemId }) => {
      try {
        return textResult(requirePortItem(options.registryDir, itemId))
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  server.registerTool(
    'port_item_criteria_show',
    {
      description:
        'Returns the acceptance criteria for one item: its revision, current-versus-expected ' +
        'entries and advisor-note dispositions (null criteria with revision 0 when none are ' +
        'recorded yet). Use it before porting or ticking to work against the current revision.',
      inputSchema: {
        itemId: z.string().min(1).describe('The port item id whose criteria to read'),
      },
    },
    async ({ itemId }) => {
      try {
        const item = requirePortItem(options.registryDir, itemId)
        return textResult({
          itemId: item.id,
          criteriaRevision: item.criteria?.revision ?? 0,
          criteria: item.criteria ?? null,
        })
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  server.registerTool(
    'port_checklist_tick',
    {
      description:
        'Returns the updated entry after ticking it done. The entry must be linked to an item: an unlinked entry is refused (link-required). It writes only when by is ' +
        'the agent holding the linked item job sheet, proofRef is a reference the item proof record ' +
        'carries (a behaviour-check evidence pointer or tier pointer), expectedRevision is the ' +
        'entry current revision, and expectedCriteriaRevision is the current criteria revision; ' +
        'any refusal writes nothing and names the current revision. Use it after checks pass to ' +
        'record done work on proof. This is the server only writing tool.',
      inputSchema: {
        entryId: z.string().min(1).describe('The checklist entry id to tick'),
        by: z.string().min(1).describe('Your agent identity; must hold the linked item job sheet'),
        proofRef: z
          .string()
          .min(1)
          .describe(
            'A proof reference from the item proof record (see port_checklist_show proofRefs)',
          ),
        expectedRevision: z
          .number()
          .int()
          .nonnegative()
          .describe('The entry revision you read; a stale value is refused'),
        expectedCriteriaRevision: z
          .number()
          .int()
          .nonnegative()
          .describe('The criteria revision you read; a stale value is refused'),
      },
    },
    async ({ entryId, by, proofRef, expectedRevision, expectedCriteriaRevision }) => {
      try {
        const ticked = tickChecklistEntry({
          registryDir: options.registryDir,
          entryId,
          by,
          proofRef,
          expectedRevision,
          expectedCriteriaRevision,
        })
        return textResult(findChecklistEntryView(options.registryDir, ticked.id) ?? ticked)
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  server.registerTool(
    'port_ticket_show',
    {
      description:
        'Returns what this workspace knows about one ticket number: the synced cache record and ' +
        'facts when a sync supplied them, plus the port items and checklist entries that reference ' +
        'it. Use it to trace an issue or pull request back to the work it asks for.',
      inputSchema: {
        number: z.number().int().positive().describe('The ticket (issue or pull request) number'),
      },
    },
    async ({ number }) => {
      try {
        return textResult(showTicket(options, number))
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  return server
}

/** Serve the checklist tools over this process stdio until stdin closes. */
export async function serveAtlasMcpStdio(options: AtlasMcpOptions): Promise<void> {
  const server = createAtlasMcpServer(options)
  const transport = new StdioServerTransport()
  await server.connect(transport)
  await new Promise<void>((resolvePromise) => {
    transport.onclose = () => resolvePromise()
    process.stdin.once('end', () => resolvePromise())
    process.stdin.once('close', () => resolvePromise())
  })
  await server.close()
}
