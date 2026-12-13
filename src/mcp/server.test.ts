import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it } from 'vitest'
import { addChecklistEntry, CHECKLIST_FILE } from '../core/checklist/store.ts'
import { assignQueuedItem, enqueueItem } from '../core/queue/store.ts'
import { savePortItem } from '../core/registry/items.ts'
import { DB_FILE, initWorkspace, loadWorkspace } from '../core/workspace/config.ts'
import type { PortItem, ProofRecord } from '../shared/contracts.ts'
import { TrackerStore } from '../tracker/tickets.ts'
import { createAtlasMcpServer } from './server.ts'

const dirs: string[] = []
const ISO = '2026-12-13T00:00:00.000Z'
const PROOF_EVIDENCE = 'pr-260 test output'

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function criteria() {
  return {
    revision: 1,
    entries: [
      {
        id: 'zoom-follows-pointer',
        tier: 'tier2' as const,
        currentBehaviour: 'Zoom centres on the canvas centre',
        expectedBehaviour: 'Zoom centres on the pointer',
        evidence: ['agent-desk:File/zoom.py'],
      },
    ],
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function proof(): ProofRecord {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'zoom works', result: 'passed', evidence: PROOF_EVIDENCE },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
  }
}

function item(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [{ number: 260, kind: 'pr' }],
    criteria: criteria(),
    proof: proof(),
    ...fields,
  }
}

interface Harness {
  registryDir: string
  client: Client
  entryId: string
  close(): Promise<void>
}

async function connectClient(registryDir: string, workspaceDir?: string): Promise<Harness> {
  const workspace = workspaceDir === undefined ? undefined : loadWorkspace(workspaceDir)
  const server = createAtlasMcpServer({ registryDir, workspace })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'port-atlas-test', version: '0.1.0' })
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  const entry = readFileSync(join(registryDir, CHECKLIST_FILE), 'utf8')
  return {
    registryDir,
    client,
    entryId: (JSON.parse(entry) as { entries: Array<{ id: string }> }).entries[0]?.id ?? '',
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

function seededRegistry(): string {
  const registry = tempDir('atlas-mcp-registry-')
  mkdirSync(join(registry, 'items'), { recursive: true })
  savePortItem(registry, item({ id: 'F-001' }))
  enqueueItem({ registryDir: registry, itemId: 'F-001', now: () => new Date(ISO) })
  assignQueuedItem({
    registryDir: registry,
    itemId: 'F-001',
    agentId: 'agent-a',
    sourcePath: join(registry, 'source'),
    targetPath: join(registry, 'target'),
    now: () => new Date(ISO),
  })
  addChecklistEntry({
    registryDir: registry,
    title: 'Zoom follows the pointer',
    itemId: 'F-001',
    ticket: { number: 260, kind: 'pr' },
  })
  return registry
}

function toolText(result: unknown): string {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content
  return content.map((part) => part.text ?? '').join('\n')
}

function toolJson<T>(result: unknown): T {
  return JSON.parse(toolText(result)) as T
}

describe('the checklist MCP tools (in-memory client)', () => {
  it('lists tools whose descriptions say what they return and when to use them', async () => {
    const harness = await connectClient(seededRegistry())
    try {
      const tools = await harness.client.listTools()
      const names = tools.tools.map((tool) => tool.name).sort()
      expect(names).toEqual([
        'port_checklist_list',
        'port_checklist_show',
        'port_checklist_tick',
        'port_item_criteria_show',
        'port_item_show',
        'port_ticket_show',
      ])
      for (const tool of tools.tools) {
        expect(tool.description, tool.name).toMatch(/Returns/)
        expect(tool.description, tool.name).toMatch(/Use (it|this|them)/)
      }
    } finally {
      await harness.close()
    }
  })

  it('reads the checklist, one entry, the item, its criteria and its ticket', async () => {
    const harness = await connectClient(seededRegistry())
    try {
      const list = toolJson<{ entries: Array<{ id: string }>; progress: unknown }>(
        await harness.client.callTool({ name: 'port_checklist_list', arguments: {} }),
      )
      expect(list.entries.map((entry) => entry.id)).toEqual([harness.entryId])
      expect(list.progress).toEqual({ done: 0, total: 1 })

      const shown = toolJson<{
        id: string
        assignee: string
        proofRefs: string[]
        currentCriteriaRevision: number
      }>(
        await harness.client.callTool({
          name: 'port_checklist_show',
          arguments: { entryId: harness.entryId },
        }),
      )
      expect(shown).toMatchObject({ assignee: 'agent-a', currentCriteriaRevision: 1 })
      expect(shown.proofRefs).toContain(PROOF_EVIDENCE)

      const criteria = toolJson<{ criteriaRevision: number; criteria: { entries: unknown[] } }>(
        await harness.client.callTool({
          name: 'port_item_criteria_show',
          arguments: { itemId: 'F-001' },
        }),
      )
      expect(criteria.criteriaRevision).toBe(1)
      expect(criteria.criteria?.entries).toHaveLength(1)

      const shownItem = toolJson<{ id: string; proof: { behaviourChecks: unknown[] } }>(
        await harness.client.callTool({ name: 'port_item_show', arguments: { itemId: 'F-001' } }),
      )
      expect(shownItem.id).toBe('F-001')
      expect(shownItem.proof?.behaviourChecks).toHaveLength(1)

      const ticket = toolJson<{ number: number; itemIds: string[]; checklistEntryIds: string[] }>(
        await harness.client.callTool({ name: 'port_ticket_show', arguments: { number: 260 } }),
      )
      expect(ticket).toMatchObject({ number: 260, itemIds: ['F-001'] })
      expect(ticket.checklistEntryIds).toEqual([harness.entryId])
    } finally {
      await harness.close()
    }
  })

  it('ticks on proof and expected revisions, visible to a second read of the same store', async () => {
    const registry = seededRegistry()
    const harness = await connectClient(registry)
    try {
      const ticked = toolJson<{ status: string; proofRef: string; rev: number }>(
        await harness.client.callTool({
          name: 'port_checklist_tick',
          arguments: {
            entryId: harness.entryId,
            by: 'agent-a',
            proofRef: PROOF_EVIDENCE,
            expectedRevision: 1,
            expectedCriteriaRevision: 1,
          },
        }),
      )
      expect(ticked).toMatchObject({ status: 'done', proofRef: PROOF_EVIDENCE, rev: 2 })
      const stored = JSON.parse(readFileSync(join(registry, CHECKLIST_FILE), 'utf8')) as {
        entries: Array<{ status: string }>
      }
      expect(stored.entries[0]?.status).toBe('done')
    } finally {
      await harness.close()
    }
  })

  it('rejects a stale revision naming the current revision, writing nothing', async () => {
    const registry = seededRegistry()
    const harness = await connectClient(registry)
    try {
      const before = readFileSync(join(registry, CHECKLIST_FILE), 'utf8')
      const result = await harness.client.callTool({
        name: 'port_checklist_tick',
        arguments: {
          entryId: harness.entryId,
          by: 'agent-a',
          proofRef: PROOF_EVIDENCE,
          expectedRevision: 99,
          expectedCriteriaRevision: 1,
        },
      })
      expect((result as { isError?: boolean }).isError).toBe(true)
      expect(toolText(result)).toContain('ATLAS_CHECKLIST_STALE_REVISION')
      expect(toolText(result)).toContain('revision 1')
      expect(readFileSync(join(registry, CHECKLIST_FILE), 'utf8')).toBe(before)
    } finally {
      await harness.close()
    }
  })

  it('refuses to tick an unlinked entry over MCP, writing nothing', async () => {
    const registry = seededRegistry()
    const plain = addChecklistEntry({ registryDir: registry, title: 'Plain requirement' })
    const harness = await connectClient(registry)
    try {
      const result = await harness.client.callTool({
        name: 'port_checklist_tick',
        arguments: {
          entryId: plain.id,
          by: 'owner',
          proofRef: 'manual scenario record 7',
          expectedRevision: plain.rev,
          expectedCriteriaRevision: 0,
        },
      })
      expect((result as { isError?: boolean }).isError).toBe(true)
      expect(toolText(result)).toMatch(/ATLAS_CHECKLIST_LINK_REQUIRED|not linked|link/i)
      const shown = toolJson<{ status: string }>(
        await harness.client.callTool({
          name: 'port_checklist_show',
          arguments: { entryId: plain.id },
        }),
      )
      expect(shown.status).toBe('open')
    } finally {
      await harness.close()
    }
  })

  it('rejects a tick from a non-holder, writing nothing', async () => {
    const registry = seededRegistry()
    const harness = await connectClient(registry)
    try {
      const before = readFileSync(join(registry, CHECKLIST_FILE), 'utf8')
      const result = await harness.client.callTool({
        name: 'port_checklist_tick',
        arguments: {
          entryId: harness.entryId,
          by: 'agent-b',
          proofRef: PROOF_EVIDENCE,
          expectedRevision: 1,
          expectedCriteriaRevision: 1,
        },
      })
      expect((result as { isError?: boolean }).isError).toBe(true)
      expect(toolText(result)).toContain('ATLAS_CHECKLIST_NOT_HOLDER')
      expect(readFileSync(join(registry, CHECKLIST_FILE), 'utf8')).toBe(before)
    } finally {
      await harness.close()
    }
  })

  it('answers unknown ids with a clear error and writes nothing through read tools', async () => {
    const registry = seededRegistry()
    const harness = await connectClient(registry)
    try {
      const before = readFileSync(join(registry, CHECKLIST_FILE), 'utf8')
      for (const call of [
        { name: 'port_checklist_show', arguments: { entryId: 'no-such-entry' } },
        { name: 'port_item_show', arguments: { itemId: 'F-999' } },
        { name: 'port_item_criteria_show', arguments: { itemId: 'F-999' } },
        { name: 'port_ticket_show', arguments: { number: 9999 } },
      ]) {
        const result = await harness.client.callTool(call)
        expect((result as { isError?: boolean }).isError, call.name).toBe(true)
        expect(toolText(result), call.name).toMatch(/No .*999|No checklist entry|No ticket/)
      }
      expect(readFileSync(join(registry, CHECKLIST_FILE), 'utf8')).toBe(before)
    } finally {
      await harness.close()
    }
  })

  it('reads a synced ticket record when the workspace cache holds one', async () => {
    const root = tempDir('atlas-mcp-workspace-')
    const source = join(root, 'source')
    const target = join(root, 'target')
    mkdirSync(source, { recursive: true })
    mkdirSync(target, { recursive: true })
    const workspaceDir = join(root, 'workspace')
    await initWorkspace({ root: workspaceDir, source, target, owner: 'acme', targetName: 'target' })
    const workspace = loadWorkspace(workspaceDir)
    const registry = workspace.registryDir
    mkdirSync(join(registry, 'items'), { recursive: true })
    savePortItem(registry, item({ id: 'F-001' }))
    addChecklistEntry({ registryDir: registry, title: 'Zoom follows the pointer', itemId: 'F-001' })
    const store = new TrackerStore(join(workspace.cacheDir, DB_FILE))
    try {
      store.upsertTickets('acme/target', [
        {
          number: 260,
          kind: 'pr',
          title: 'Port zoom',
          state: 'open',
          labels: ['port'],
          body: '<!-- port-atlas: F-001 -->',
          url: 'https://example.invalid/pull/260',
          createdAt: ISO,
          updatedAt: ISO,
          itemIds: ['F-001'],
          fetchedAt: ISO,
        },
      ])
    } finally {
      store.close()
    }
    const harness = await connectClient(registry, workspaceDir)
    try {
      const ticket = toolJson<{ ticket: { title: string } | null; facts: { state: string } }>(
        await harness.client.callTool({ name: 'port_ticket_show', arguments: { number: 260 } }),
      )
      expect(ticket.ticket?.title).toBe('Port zoom')
      expect(ticket.facts?.state).toBe('open')
    } finally {
      await harness.close()
    }
  })

  it('serves the tools over real stdio from the atlas mcp command', async () => {
    const root = tempDir('atlas-mcp-stdio-')
    const source = join(root, 'source')
    const target = join(root, 'target')
    mkdirSync(source, { recursive: true })
    mkdirSync(target, { recursive: true })
    const workspaceDir = join(root, 'workspace')
    await initWorkspace({ root: workspaceDir, source, target, owner: 'acme' })
    const cliPath = fileURLToPath(new URL('../cli/main.ts', import.meta.url))
    const child = spawn(process.execPath, [cliPath, 'mcp'], { cwd: workspaceDir })
    try {
      const messages: Array<{ id?: number; result?: { tools?: Array<{ name: string }> } }> = []
      let buffer = ''
      const onData = (chunk: Buffer): void => {
        buffer += chunk.toString('utf8')
        for (const line of buffer.split('\n')) {
          if (line.trim() === '') continue
          messages.push(JSON.parse(line) as (typeof messages)[number])
        }
        buffer = buffer.split('\n').at(-1) ?? ''
      }
      child.stdout.on('data', onData)
      const init = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'stdio-test', version: '0.1.0' },
        },
      }
      child.stdin.write(`${JSON.stringify(init)}\n`)
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
      )
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
      )
      const deadline = Date.now() + 20_000
      while (!messages.some((message) => message.id === 2) && Date.now() < deadline) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
      }
      const toolsMessage = messages.find((message) => message.id === 2)
      expect(toolsMessage?.result?.tools?.map((tool) => tool.name)).toContain('port_checklist_tick')
    } finally {
      child.stdin.end()
      child.kill()
      // Windows refuses to delete a folder a just-killed child still holds open.
      await Promise.race([
        once(child, 'exit').catch(() => undefined),
        new Promise((resolvePromise) => setTimeout(resolvePromise, 5000)),
      ])
    }
  }, 30000)
})
