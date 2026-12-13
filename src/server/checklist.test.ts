import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assignQueuedItem, enqueueItem } from '../core/queue/store.ts'
import { savePortItem } from '../core/registry/items.ts'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import type { PortItem, ProofRecord } from '../shared/contracts.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4313'
const ISO = '2026-12-13T00:00:00.000Z'
const PROOF_EVIDENCE = 'pr-260 test output'

afterEach(() => {
  while (servers.length > 0) servers.pop()?.close()
  while (roots.length > 0) {
    const root = roots.pop()
    if (root !== undefined) rmSync(root, { recursive: true, force: true })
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

async function boot(): Promise<{ workspace: Workspace; cookie: string }> {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-checklist-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
  const workspace = workspaceFrom(root, {
    schemaVersion: 1,
    repositories: [
      {
        name: 'agent-desk',
        path: join(root, 'agent-desk'),
        role: 'source',
        github: { owner: 'kanitmann01', name: 'agent-desk' },
      },
      {
        name: 'nexuus-bot',
        path: join(root, 'nexuus-bot'),
        role: 'target',
        github: { owner: 'kanitmann01', name: 'nexuus-bot' },
      },
    ],
    adapters: { substrate: 'graphify' },
    runner: 'hermes',
  })
  savePortItem(workspace.registryDir, item({ id: 'F-001' }))
  enqueueItem({ registryDir: workspace.registryDir, itemId: 'F-001', now: () => new Date(ISO) })
  assignQueuedItem({
    registryDir: workspace.registryDir,
    itemId: 'F-001',
    agentId: 'agent-a',
    sourcePath: join(root, 'source'),
    targetPath: join(root, 'target'),
    now: () => new Date(ISO),
  })
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4313,
    status: async () => ({
      workspace: workspace.root,
      build: null,
      stale: false,
      nodes: 0,
      repositories: [],
    }),
  })
  servers.push(server)
  const exchange = await server.app.request(`${ORIGIN}/api/session`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ token: server.session.token }),
  })
  const cookie = (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  return { workspace, cookie }
}

function authed(cookie: string, body?: unknown): RequestInit {
  return {
    method: body === undefined ? 'GET' : 'POST',
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

async function call(
  server: ServerApp,
  cookie: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await server.app.request(`${ORIGIN}${path}`, authed(cookie, body))
  return { status: response.status, json: (await response.json()) as Record<string, unknown> }
}

describe('the checklist HTTP resource (real builder)', () => {
  it('adds, nests, ticks on proof over HTTP, and refuses a stale tick writing nothing', async () => {
    const { workspace, cookie } = await boot()
    const server = servers[0] as ServerApp

    const added = await call(server, cookie, '/api/checklist', {
      title: 'Zoom follows the pointer',
      itemId: 'F-001',
      ticket: { number: 260, kind: 'pr' },
    })
    expect(added.status).toBe(200)
    const entry = (added.json.entry ?? {}) as { id: string; rev: number; criteriaRevision: number }
    expect(entry.criteriaRevision).toBe(1)

    const child = await call(server, cookie, '/api/checklist', {
      title: 'Child requirement',
      parentId: entry.id,
    })
    expect(((child.json.entry ?? {}) as { parentId?: string }).parentId).toBe(entry.id)

    const before = readFileSync(join(workspace.registryDir, 'checklist.json'), 'utf8')
    const stale = await call(server, cookie, `/api/checklist/${entry.id}/tick`, {
      by: 'agent-a',
      proofRef: PROOF_EVIDENCE,
      expectedRevision: 99,
      expectedCriteriaRevision: 1,
    })
    expect(stale.status).toBe(409)
    expect(((stale.json.error ?? {}) as { code?: string }).code).toBe(
      'ATLAS_CHECKLIST_STALE_REVISION',
    )
    expect(readFileSync(join(workspace.registryDir, 'checklist.json'), 'utf8')).toBe(before)

    const noProof = await call(server, cookie, `/api/checklist/${entry.id}/tick`, {
      by: 'agent-a',
      proofRef: '',
      expectedRevision: entry.rev,
      expectedCriteriaRevision: 1,
    })
    expect(noProof.status).toBe(400)

    const ticked = await call(server, cookie, `/api/checklist/${entry.id}/tick`, {
      by: 'agent-a',
      proofRef: PROOF_EVIDENCE,
      expectedRevision: entry.rev,
      expectedCriteriaRevision: 1,
    })
    expect(ticked.status).toBe(200)
    expect(((ticked.json.entry ?? {}) as { status?: string }).status).toBe('done')

    const view = await call(server, cookie, '/api/checklist')
    expect(view.json.progress).toEqual({ done: 1, total: 2 })
    const entries = view.json.entries as Array<{ title: string; depth: number; assignee?: string }>
    expect(entries.map((e) => e.title)).toEqual(['Zoom follows the pointer', 'Child requirement'])
    expect(entries[1]?.depth).toBe(1)

    const unknown = await call(server, cookie, '/api/checklist/no-such-entry/tick', {
      by: 'agent-a',
      proofRef: PROOF_EVIDENCE,
      expectedRevision: 1,
      expectedCriteriaRevision: 1,
    })
    expect(unknown.status).toBe(404)
  })

  it('previews pasted lines writing nothing, confirms them, and refuses a stale confirm', async () => {
    const { workspace, cookie } = await boot()
    const server = servers[0] as ServerApp

    const preview = await call(server, cookie, '/api/checklist/paste-preview', {
      text: '- Pasted one\n\n2. Pasted two\n- [ ] Pasted three',
    })
    expect(preview.status).toBe(200)
    const previewBody = preview.json as {
      entries: Array<{ id: string; title: string }>
      checklistRevision: string
    }
    expect(previewBody.entries.map((entry) => entry.title)).toEqual([
      'Pasted one',
      'Pasted two',
      'Pasted three',
    ])
    // The preview wrote nothing: the checklist file does not exist yet.
    expect(existsSync(join(workspace.registryDir, 'checklist.json'))).toBe(false)

    const confirmed = await call(server, cookie, '/api/checklist/paste-confirm', {
      entries: previewBody.entries,
      expectedChecklistRevision: previewBody.checklistRevision,
    })
    expect(confirmed.status).toBe(200)
    const confirmedEntries = confirmed.json.entries as Array<{ title: string; status: string }>
    expect(confirmedEntries.map((entry) => entry.title)).toEqual([
      'Pasted one',
      'Pasted two',
      'Pasted three',
    ])
    expect(confirmedEntries.every((entry) => entry.status === 'open')).toBe(true)

    // A second confirm of the same preview is now stale and writes nothing new.
    const before = readFileSync(join(workspace.registryDir, 'checklist.json'), 'utf8')
    const stale = await call(server, cookie, '/api/checklist/paste-confirm', {
      entries: previewBody.entries,
      expectedChecklistRevision: previewBody.checklistRevision,
    })
    expect(stale.status).toBe(409)
    expect(((stale.json.error ?? {}) as { code?: string }).code).toBe(
      'ATLAS_CHECKLIST_STALE_REVISION',
    )
    expect(readFileSync(join(workspace.registryDir, 'checklist.json'), 'utf8')).toBe(before)

    const empty = await call(server, cookie, '/api/checklist/paste-preview', { text: ' \n\n' })
    expect(empty.status).toBe(200)
    expect((empty.json.entries as unknown[]).length).toBe(0)
  })
})
