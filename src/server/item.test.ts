import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateLegacyProofQualification } from '../core/board/qualification.ts'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import { legacyProofQualification } from '../testing/acceptance-fixture.ts'
import { ownerInapplicabilityGateRecord } from '../testing/inapplicability-fixture.ts'
import { normalizedLeannessFixture } from '../testing/leanness-fixture.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4317'
const ISO = '2026-12-13T00:00:00.000Z'

function approvedCriteria() {
  return {
    revision: 1,
    entries: [
      {
        id: 'zoom-follows-pointer',
        tier: 'tier2',
        currentBehaviour: 'Zoom centres on the canvas centre',
        expectedBehaviour: 'Zoom centres on the pointer',
        evidence: ['agent-desk:File/zoom.py'],
      },
    ],
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function returnedProof() {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260 test output' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched',
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [
      {
        tier: 'tier0',
        sourceBehaviour: 'old wording',
        targetDifference: 'new wording',
        reason: 'localise',
      },
    ],
    leanness: {
      singleUseHelpers: ['zoom-helper'],
      productionLoc: 10,
      testLoc: 5,
    },
    qualification: legacyProofQualification(),
  }
}

function validationBinding() {
  const hash = 'a'.repeat(64)
  return {
    contractVersion: 1 as const,
    implementationRevision: {
      portingRunId: 'run-port-1',
      branch: 'port/F-001-run-port-1',
      baseCommit: 'base1',
      headCommit: 'head1',
      treeHash: hash,
      authoritativeSourceCount: 1,
      authoritativeSourceDigest: hash,
    },
    configDigest: hash,
    config: {
      sources: { include: ['src/**/*.ts'], exclude: [] },
      validationCommands: [{ id: 'check', argv: ['node', 'check.cjs'] }],
      generatedArtifacts: [],
      tests: { command: ['node', 'test.cjs'], checkKind: 'unit' as const },
    },
    validationResults: [
      {
        id: 'check',
        argv: ['node', 'check.cjs'],
        exitCode: 0,
        outcome: 'passed' as const,
        startedAt: ISO,
        endedAt: ISO,
        durationMs: 1,
        logPath: '.atlas/runs/run-prove-1/validation-check.log',
        logDigest: hash,
      },
    ],
    generatedArtifacts: [],
    tests: { command: ['node', 'test.cjs'], checkKind: 'unit' as const },
  }
}

function itemFile(id: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    id,
    title: `Item ${id}`,
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [{ number: 260, kind: 'pr' }],
    criteria: approvedCriteria(),
    proof: returnedProof(),
    ...extra,
  })
}

function writeItem(root: string, id: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(join(root, 'registry', 'items', `${id}.json`), itemFile(id, extra))
}

function testWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-item-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
  mkdirSync(join(root, 'agent-desk', 'src'), { recursive: true })
  mkdirSync(join(root, 'nexuus-bot'), { recursive: true })
  writeFileSync(join(root, 'agent-desk', 'zoom.py'), 'zoom 1\nzoom 2\nzoom 3\n', 'utf8')
  writeFileSync(join(root, 'agent-desk', 'src', 'lib.py'), 'lib 1\nlib 2\nlib 3\n', 'utf8')
  writeFileSync(join(root, 'agent-desk', 'package.json'), '{}\n', 'utf8')
  writeItem(root, 'F-001')
  // No proof and no criteria: explicit absences, gate and queue facts present.
  writeItem(root, 'F-002', { criteria: undefined, proof: undefined })
  // Criteria present but unapproved, with a pending advisor note.
  writeItem(root, 'F-004', {
    proof: undefined,
    criteria: {
      revision: 1,
      entries: [approvedCriteria().entries[0]],
      advisorNotes: [{ id: 'note-1', text: 'watch pan' }],
    },
  })
  return workspaceFrom(root, {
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
}

async function boot(): Promise<{ workspace: Workspace; server: ServerApp; cookie: string }> {
  const workspace = testWorkspace()
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4317,
    status: async () => ({
      workspace: workspace.root,
      build: null,
      stale: true,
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
  return { workspace, server, cookie }
}

function authed(cookie: string, body?: unknown): RequestInit {
  return {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      origin: ORIGIN,
      cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

async function call(
  server: ServerApp,
  cookie: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: never }> {
  const res = await server.app.request(`${ORIGIN}${path}`, authed(cookie, body))
  return { status: res.status, json: (await res.json()) as never }
}

interface ItemReadBody {
  itemId: string
  item: { id: string; proof?: unknown; criteria?: unknown }
  proof: Record<string, unknown> | null
  proofPresent: boolean
  proofDigest: string | null
  leanness: Record<string, unknown> | null
  authoritativeValidation: Record<string, unknown> | null
  criteria: Record<string, unknown> | null
  criteriaRevision: number | null
  gate: {
    present: boolean
    revision: number | null
    approved: boolean
    passes: boolean
    blockers: string[]
    pendingNotes: string[]
  }
  queue: {
    state: string
    position: number | null
    assignment: { agentId: string } | null
    entry: { state: string; assignment?: { agentId: string } } | null
    ready: boolean
    blockers: Array<{ kind: string; message: string }>
  }
  board: {
    vocabulary: string
    label: string
    column: string | null
    columnLabel: string | null
    reason: string
    blockers: string[]
    proofBlockers: string[]
    gateBlockers: string[]
  }
  lifecycle: {
    vocabulary: string
    label: string
    derivedWithoutTicketFacts: boolean
    status: string
    reason: string
  }
}

interface ErrorBody {
  error: { code: string; message: string; why?: string; fix?: string; preserved?: string }
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('the item read route (real builder, real handler)', () => {
  it('returns proof, criteria with revision, gate, queue state, both status vocabularies and the digest in one answer', async () => {
    const { server, cookie } = await boot()
    expect((await call(server, cookie, '/api/queue/F-001/enqueue', {})).status).toBe(200)
    expect(
      (await call(server, cookie, '/api/queue/F-001/assign', { agentId: 'agent-a' })).status,
    ).toBe(200)

    const read = await call(server, cookie, '/api/items/F-001')
    expect(read.status).toBe(200)
    const body = read.json as unknown as ItemReadBody
    expect(body.itemId).toBe('F-001')
    expect(body.item.id).toBe('F-001')
    expect(body.proof).toEqual(returnedProof())
    expect(body.proofPresent).toBe(true)
    expect(body.proofDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(body.authoritativeValidation).toBeNull()
    expect(body.criteria).toMatchObject({ revision: 1 })
    expect(body.criteriaRevision).toBe(1)
    expect(body.gate).toMatchObject({ present: true, revision: 1, approved: true, passes: true })
    expect(body.gate.blockers).toEqual([])
    expect(body.queue.state).toBe('assigned')
    expect(body.queue.position).toBe(0)
    expect(body.queue.assignment?.agentId).toBe('agent-a')
    expect(body.queue.entry?.state).toBe('assigned')
    // Both vocabularies, each labelled, never conflated (D29).
    expect(body.lifecycle.vocabulary).toBe('lifecycle')
    expect(body.lifecycle.label).toMatch(/derived without ticket facts/)
    expect(body.lifecycle.derivedWithoutTicketFacts).toBe(true)
    // No proof blocker except the unapproved exception, leanness breach and owner confirmation.
    expect(body.lifecycle.status).toBe('inreview')
    expect(body.board.vocabulary).toBe('board-column')
    expect(body.board.label).toMatch(/board column/i)
    expect(body.board.column).toBe('blocked')
    expect(body.board.proofBlockers.join(' ')).toMatch(/exception "new wording" is not approved/)
    expect(body.board.gateBlockers).toEqual([])
  })

  it('exposes the authoritative validation binding on the item read and keeps historical proofs readable', async () => {
    const { workspace, server, cookie } = await boot()
    const historical = (await call(server, cookie, '/api/items/F-001'))
      .json as unknown as ItemReadBody
    expect(historical.authoritativeValidation).toBeNull()
    expect(historical.proofDigest).toMatch(/^[0-9a-f]{64}$/)

    const binding = validationBinding()
    writeItem(workspace.root, 'F-001', {
      proof: { ...returnedProof(), authoritativeValidation: binding },
    })
    const read = (await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody
    expect(read.authoritativeValidation).toEqual(binding)
    expect(read.proofDigest).not.toBe(historical.proofDigest)
    expect(read.proofDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(read.lifecycle.status).toBe('inreview')

    const approved = await call(server, cookie, '/api/board/F-001/approve-exception', {
      by: 'Dana',
      targetDifference: 'new wording',
      expectedProofDigest: read.proofDigest,
    })
    expect(approved.status).toBe(200)
    const afterApproval = (await call(server, cookie, '/api/items/F-001'))
      .json as unknown as ItemReadBody
    expect(afterApproval.proofDigest).toBe(read.proofDigest)
    expect(afterApproval.authoritativeValidation).toEqual(binding)
  })

  it('exposes normalized leanness on the item read while keeping historical proofs readable', async () => {
    const { workspace, server, cookie } = await boot()
    const historical = (await call(server, cookie, '/api/items/F-001'))
      .json as unknown as ItemReadBody
    expect(historical.leanness).toEqual({
      singleUseHelpers: ['zoom-helper'],
      productionLoc: 10,
      testLoc: 5,
    })
    expect(historical.proof?.leanness).not.toHaveProperty('normalized')

    const normalized = normalizedLeannessFixture()
    writeItem(workspace.root, 'F-001', {
      proof: {
        ...returnedProof(),
        leanness: {
          singleUseHelpers: ['zoom-helper'],
          productionLoc: 10,
          testLoc: 5,
          normalized,
        },
      },
    })
    const read = (await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody
    expect(read.leanness).toMatchObject({ normalized })
    expect(read.proof?.leanness).toMatchObject({ normalized })
    expect(read.proofDigest).not.toBe(historical.proofDigest)
    expect(read.proofDigest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is the sole issuer of the digest: the digest is stable across reads, survives owner approvals, and a client-supplied value is ignored', async () => {
    const { workspace, server, cookie } = await boot()
    migrateLegacyProofQualification({
      registryDir: workspace.registryDir,
      itemId: 'F-001',
      identity: 'owner',
      by: 'owner',
    })
    const first = (await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody
    const second = (await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody
    expect(second.proofDigest).toBe(first.proofDigest)

    const forged = await server.app.request(
      `${ORIGIN}/api/items/F-001?proofDigest=${'0'.repeat(64)}`,
      authed(cookie),
    )
    expect(forged.status).toBe(200)
    expect(((await forged.json()) as ItemReadBody).proofDigest).toBe(first.proofDigest)

    // Owner approvals are outputs of the gate actions, so applying them after
    // reading must not invalidate the just-read digest. The gate routes now
    // require that digest (ticket #96); the first-read digest stays valid
    // across all three approvals because they are excluded from it.
    expect(
      (
        await call(server, cookie, '/api/board/F-001/approve-exception', {
          by: 'Dana',
          targetDifference: 'new wording',
          expectedProofDigest: first.proofDigest,
        })
      ).status,
    ).toBe(200)
    expect(
      ((await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody)
        .proofDigest,
    ).toBe(first.proofDigest)

    expect(
      (
        await call(server, cookie, '/api/board/F-001/approve-leanness', {
          by: 'Dana',
          expectedProofDigest: first.proofDigest,
        })
      ).status,
    ).toBe(200)
    expect(
      ((await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody)
        .proofDigest,
    ).toBe(first.proofDigest)

    // Confirming done adds owner confirmation: still the same digest, and the
    // item derives verified / done through proof and owner confirmation.
    expect(
      (
        await call(server, cookie, '/api/board/F-001/confirm-done', {
          by: 'Dana',
          expectedProofDigest: first.proofDigest,
        })
      ).status,
    ).toBe(200)
    const confirmed = (await call(server, cookie, '/api/items/F-001'))
      .json as unknown as ItemReadBody
    expect(confirmed.proofDigest).toBe(first.proofDigest)
    expect(confirmed.lifecycle.status).toBe('verified')
    expect(confirmed.board.column).toBe('done')
  })

  it('changes the digest when a stored behaviour check, tier, exception or leanness figure changes', async () => {
    const { workspace, server, cookie } = await boot()
    const base = ((await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody)
      .proofDigest
    const mutations: Array<(proof: ReturnType<typeof returnedProof>) => void> = [
      (proof) => {
        proof.behaviourChecks = proof.behaviourChecks.map((check) => ({
          ...check,
          result: 'failed',
        }))
      },
      (proof) => {
        proof.tiers = proof.tiers.map((tier, index) =>
          index === 0 ? { ...tier, outcome: 'excepted' } : tier,
        )
      },
      (proof) => {
        proof.exceptions = proof.exceptions.map((exception) => ({
          ...exception,
          reason: 'a different reason',
        }))
      },
      (proof) => {
        if (proof.leanness !== undefined) proof.leanness = { ...proof.leanness, productionLoc: 99 }
      },
    ]
    for (const mutate of mutations) {
      const proof = returnedProof()
      mutate(proof)
      writeItem(workspace.root, 'F-001', { proof })
      const read = (await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody
      expect(read.proofDigest).not.toBe(base)
      writeItem(workspace.root, 'F-001')
      const restored = (await call(server, cookie, '/api/items/F-001'))
        .json as unknown as ItemReadBody
      expect(restored.proofDigest).toBe(base)
    }
  })

  it('returns explicit absences for a no-proof, no-criteria item, with gate and queue facts still present', async () => {
    const { server, cookie } = await boot()
    const read = await call(server, cookie, '/api/items/F-002')
    expect(read.status).toBe(200)
    const body = read.json as unknown as ItemReadBody
    expect(body.proof).toBeNull()
    expect(body.proofPresent).toBe(false)
    expect(body.proofDigest).toBeNull()
    expect(body.criteria).toBeNull()
    expect(body.criteriaRevision).toBeNull()
    expect(body.gate.present).toBe(false)
    expect(body.gate.revision).toBeNull()
    expect(body.gate.passes).toBe(false)
    expect(body.gate.blockers).toEqual(['acceptance criteria are not recorded for this item'])
    expect(body.queue.state).toBe('not-queued')
    expect(body.queue.entry).toBeNull()
    expect(body.queue.assignment).toBeNull()
    expect(body.queue.position).toBeNull()
    // The ticket ref exists but no synced facts were passed, so the linked
    // pull request reads as open (inreview), never as a fact-loaded ported.
    expect(body.lifecycle.status).toBe('inreview')
    expect(body.lifecycle.derivedWithoutTicketFacts).toBe(true)
    expect(body.board.column).toBe('waiting')
    expect(body.board.gateBlockers).toEqual(['acceptance criteria are not recorded for this item'])
  })

  it('carries the criteria gate blockers verbatim', async () => {
    const { server, cookie } = await boot()
    const body = (await call(server, cookie, '/api/items/F-004')).json as unknown as ItemReadBody
    expect(body.criteriaRevision).toBe(1)
    expect(body.gate.passes).toBe(false)
    expect(body.gate.pendingNotes).toEqual(['note-1'])
    expect(body.gate.blockers).toEqual([
      'advisor note "note-1" is neither converted to a named check nor waived by the owner',
      'criteria revision 1 is not approved by the owner',
    ])
    expect(body.proof).toBeNull()
    expect(body.queue.state).toBe('not-queued')
  })

  it('answers an unknown item id with the coded 404 anatomy and writes nothing', async () => {
    const { workspace, server, cookie } = await boot()
    const before = readFileSync(join(workspace.registryDir, 'items', 'F-001.json'), 'utf8')
    const missing = await call(server, cookie, '/api/items/F-999')
    expect(missing.status).toBe(404)
    const body = missing.json as unknown as ErrorBody
    expect(body.error.code).toBe('CONSOLE_ITEM_NOT_FOUND')
    expect(body.error.message).toContain('F-999')
    expect(body.error.why).toBeTruthy()
    expect(body.error.fix).toBeTruthy()
    expect(body.error.preserved).toBeTruthy()
    expect(readFileSync(join(workspace.registryDir, 'items', 'F-001.json'), 'utf8')).toBe(before)
  })

  it('refuses an invalid stored item by name, like the registry loader, and writes nothing', async () => {
    const { workspace, server, cookie } = await boot()
    writeFileSync(
      join(workspace.registryDir, 'items', 'F-BAD.json'),
      JSON.stringify({ schemaVersion: 1, id: 'F-BAD' }),
    )
    const read = await call(server, cookie, '/api/items/F-001')
    expect(read.status).toBe(500)
    const body = read.json as unknown as ErrorBody
    expect(body.error.code).toBe('ATLAS_ITEM_INVALID')
    expect(body.error.message).toContain('F-BAD.json')
    expect(body.error.why ?? '').toContain('title')
    expect(body.error.fix).toBeTruthy()
  })

  it('reads the six D35 outcomes with rationale and never counts extraction-unavailable as done', async () => {
    const { workspace, server, cookie } = await boot()
    writeItem(workspace.root, 'F-001', {
      proof: {
        ...returnedProof(),
        tiers: [
          {
            tier: 'tier0',
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'agent-desk:File/src/lib.py',
            inapplicability: {
              basis: 'no-capability-layer',
              evidence: ['agent-desk:File/src/lib.py', 'agent-desk:File/package.json'],
            },
            approver: 'Dana',
            gateRecord: ownerInapplicabilityGateRecord(),
          },
          {
            tier: 'tier1',
            outcome: 'mismatched',
            sourcePointer: 'agent-desk:Screen/main',
            targetPointer: 'nexuus-bot:Screen/other',
          },
          {
            tier: 'tier2',
            outcome: 'extraction-unavailable',
            sourcePointer: 'agent-desk:Symbol/parse',
            rationale: 'tier not present in source/target extraction',
          },
          {
            tier: 'tier3',
            outcome: 'missing',
            sourcePointer: 'agent-desk:DataPoint/zoom',
          },
        ],
        exceptions: [],
        ownerConfirmation: { by: 'Dana', at: ISO },
      },
    })
    const read = (await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody
    expect(read.proof?.tiers).toEqual([
      {
        tier: 'tier0',
        outcome: 'genuinely-not-applicable',
        sourcePointer: 'agent-desk:File/src/lib.py',
        inapplicability: {
          basis: 'no-capability-layer',
          evidence: ['agent-desk:File/src/lib.py', 'agent-desk:File/package.json'],
        },
        approver: 'Dana',
        gateRecord: ownerInapplicabilityGateRecord(),
      },
      {
        tier: 'tier1',
        outcome: 'mismatched',
        sourcePointer: 'agent-desk:Screen/main',
        targetPointer: 'nexuus-bot:Screen/other',
      },
      {
        tier: 'tier2',
        outcome: 'extraction-unavailable',
        sourcePointer: 'agent-desk:Symbol/parse',
        rationale: 'tier not present in source/target extraction',
      },
      {
        tier: 'tier3',
        outcome: 'missing',
        sourcePointer: 'agent-desk:DataPoint/zoom',
      },
    ])
    expect(read.board.column).toBe('blocked')
    expect(read.board.proofBlockers.join(' ')).toContain('is mismatched')
    expect(read.board.proofBlockers.join(' ')).toContain('is extraction-unavailable')
    expect(read.board.proofBlockers.join(' ')).toContain('is missing expected functionality')
    expect(read.board.proofBlockers.join(' ')).not.toContain('Tier 0 capability')
    const counts = (await call(server, cookie, '/api/counts')).json as unknown as {
      itemCounts: { total: number; done: number; excepted: number; notDone: number }
      overview: { needsYou: Array<{ itemId: string; detail: string }> }
    }
    expect(counts.itemCounts.done).toBe(0)
    expect(counts.itemCounts.notDone).toBe(3)
    expect(counts.overview.needsYou.find((entry) => entry.itemId === 'F-001')?.detail).toContain(
      'extraction-unavailable',
    )
  })

  it('blocks a hand-written approver without a D38 gate record on read, status and board', async () => {
    const { workspace, server, cookie } = await boot()
    const tiers = (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) =>
      tier === 'tier0'
        ? {
            tier,
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'agent-desk:File/src/lib.py',
            inapplicability: {
              basis: 'no-capability-layer',
              evidence: ['agent-desk:File/src/lib.py'],
            },
            approver: 'handwritten',
          }
        : {
            tier,
            outcome: 'matched',
            sourcePointer: `agent-desk:${tier}`,
            targetPointer: `nexuus-bot:${tier}`,
          },
    )
    writeItem(workspace.root, 'F-001', {
      proof: {
        ...returnedProof(),
        tiers,
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
        ownerConfirmation: { by: 'Dana', at: ISO },
      },
    })
    const read = (await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody
    expect(read.board.column).toBe('blocked')
    expect(read.board.proofBlockers.join(' ')).toContain(
      'Tier 0 capability (tier0) inapplicability approval has no D38 gate record',
    )
    expect(read.lifecycle.status).not.toBe('verified')
  })

  it('keeps a historical vague genuinely-not-applicable proof readable and blocks it instead of auto-passing', async () => {
    const { workspace, server, cookie } = await boot()
    const tiers = (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) =>
      tier === 'tier0'
        ? {
            tier,
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'agent-desk:File/src/lib.py',
            rationale: 'n/a',
          }
        : {
            tier,
            outcome: 'matched',
            sourcePointer: `agent-desk:${tier}`,
            targetPointer: `nexuus-bot:${tier}`,
          },
    )
    writeItem(workspace.root, 'F-001', {
      proof: {
        ...returnedProof(),
        tiers,
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
        ownerConfirmation: { by: 'Dana', at: ISO },
      },
    })
    const read = (await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody
    const readTiers = (read.proof as { tiers: unknown[] }).tiers
    expect(readTiers[0]).toEqual({
      tier: 'tier0',
      outcome: 'genuinely-not-applicable',
      sourcePointer: 'agent-desk:File/src/lib.py',
      rationale: 'n/a',
    })
    expect(read.board.column).toBe('blocked')
    expect(read.board.proofBlockers.join(' ')).toContain(
      'Tier 0 capability (tier0) is genuinely-not-applicable without a supporting rationale',
    )
    expect(read.board.proofBlockers.join(' ')).toContain('structured support required')
    expect(read.lifecycle.status).not.toBe('verified')
  })

  it('blocks a hand-written structured genuine-not-applicable proof with invented evidence until owner approval', async () => {
    const { workspace, server, cookie } = await boot()
    const tiers = (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) =>
      tier === 'tier0'
        ? {
            tier,
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'agent-desk:File/src/lib.py',
            inapplicability: {
              basis: 'no-capability-layer',
              evidence: ['agent-desk:File/does-not-exist.ts'],
            },
          }
        : {
            tier,
            outcome: 'matched',
            sourcePointer: `agent-desk:${tier}`,
            targetPointer: `nexuus-bot:${tier}`,
          },
    )
    writeItem(workspace.root, 'F-001', {
      proof: {
        ...returnedProof(),
        tiers,
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
        ownerConfirmation: { by: 'Dana', at: ISO },
      },
    })
    const read = (await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody
    expect(read.board.column).toBe('blocked')
    expect(read.board.proofBlockers.join(' ')).toContain(
      'Tier 0 capability (tier0) is genuinely-not-applicable without owner approval of its structured support',
    )
    expect(read.lifecycle.status).not.toBe('verified')
  })

  it('keeps a historical legacy excepted proof readable and labels its legacy blocker', async () => {
    const { workspace, server, cookie } = await boot()
    const legacyProof = {
      ...returnedProof(),
      tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
        tier,
        outcome: tier === 'tier0' ? 'excepted' : 'matched',
        sourcePointer: `agent-desk:${tier}`,
        targetPointer: `nexuus-bot:${tier}`,
      })),
      exceptions: [
        {
          tier: 'tier0',
          sourceBehaviour: 'source tier not extracted',
          targetDifference: 'target tier not extracted',
          reason: 'tier not present in source/target extraction',
          approver: 'Dana',
        },
      ],
      leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
      ownerConfirmation: { by: 'Dana', at: ISO },
    }
    writeItem(workspace.root, 'F-001', { proof: legacyProof })
    const read = (await call(server, cookie, '/api/items/F-001')).json as unknown as ItemReadBody
    expect(read.proof?.tiers).toEqual(legacyProof.tiers)
    expect(read.board.column).toBe('blocked')
    expect(read.board.proofBlockers.join(' ')).toContain(
      'Tier 0 capability (tier0) is legacy excepted for an extraction gap',
    )
    expect(read.lifecycle.status).toBe('inreview')
  })
})
