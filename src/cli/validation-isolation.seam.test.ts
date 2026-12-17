import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  proofQualificationBlockers,
  qualifyProductProofWrite,
} from '../core/board/qualification.ts'
import { registryProofAssessment } from '../core/board/registry-blockers.ts'
import { addIdentity, setWorkspaceClassification } from '../core/identity/store.ts'
import { proofDigest } from '../core/proof/digest.ts'
import { findPortItem, savePortItem } from '../core/registry/items.ts'
import { writeProposalFixture } from '../core/review/fixture.test-utils.ts'
import { loadWorkspace } from '../core/workspace/config.ts'
import { createServerApp, type ServerApp } from '../server/app.ts'
import { createRunnerStub } from '../swarm/stub.test-utils.ts'
import {
  type CommandResult,
  createSeam,
  parseJson,
  runInProcess,
  type Seam,
} from './seam.test-utils.ts'

const ORIGIN = 'http://127.0.0.1:4398'
const ISO = '2026-12-17T00:00:00.000Z'
const seams: Seam[] = []
const servers: ServerApp[] = []

afterEach(() => {
  while (servers.length > 0) servers.pop()?.close()
  while (seams.length > 0) seams.pop()?.cleanup()
})

function jsonDocuments(text: string): unknown[] {
  const documents: unknown[] = []
  let buffer = ''
  for (const line of text.split('\n')) {
    buffer += `${line}\n`
    try {
      documents.push(JSON.parse(buffer))
      buffer = ''
    } catch {
      // Not complete yet.
    }
  }
  return documents
}

function lastJson<T>(result: CommandResult): T {
  const docs = jsonDocuments(result.stdout)
  const last = docs.at(-1)
  if (last === undefined) throw new Error(`no JSON in stdout: ${result.stdout}\n${result.stderr}`)
  return last as T
}

async function bootServer(seam: Seam): Promise<{ server: ServerApp; cookie: string }> {
  const workspace = loadWorkspace(seam.workspace)
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4398,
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
  expect(cookie).not.toBe('')
  return { server, cookie }
}

interface HttpResult {
  status: number
  json: unknown
  text: string
}

async function call(
  server: ServerApp,
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
  identity?: string,
  credential?: string,
): Promise<HttpResult> {
  const headers: Record<string, string> = { origin: ORIGIN, cookie }
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (identity !== undefined) headers['x-atlas-identity'] = identity
  if (credential !== undefined) headers['x-atlas-identity-credential'] = credential
  const response = await server.app.request(`${ORIGIN}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: response.status, json, text }
}

function criteria() {
  return {
    revision: 1,
    entries: [
      {
        id: 'hello-check',
        tier: 'tier2' as const,
        currentBehaviour: 'hello(name) returns hi plus the name',
        expectedBehaviour: 'hello(name) returns hi plus the name',
        evidence: ['src/app.py:1'],
      },
    ],
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function matchedProof() {
  return {
    behaviourChecks: [
      { kind: 'unit' as const, name: 'hello works', result: 'passed' as const, evidence: 'pr-1' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: 'agent-desk:File/src/app.py',
      targetPointer: 'nexuus-bot:File/src/app.ts',
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 4, testLoc: 1 },
  }
}

function mappingBehaviour(itemId: string): string {
  const answer = JSON.stringify({
    itemId,
    conformance: [
      {
        tier: 'tier0',
        outcome: 'matched',
        sourcePointer: 'agent-desk:File/src/app.py',
        targetPointer: 'nexuus-bot:File/src/app.ts',
        evidence: ['src/app.py:1'],
      },
      {
        tier: 'tier1',
        outcome: 'excepted',
        sourcePointer: 'agent-desk:File/src/app.py',
        targetPointer: 'nexuus-bot:File/src/app.ts',
        evidence: ['src/app.py:1'],
      },
      {
        tier: 'tier2',
        outcome: 'matched',
        sourcePointer: 'agent-desk:File/src/app.py',
        targetPointer: 'nexuus-bot:File/src/app.ts',
        evidence: ['src/app.py:1'],
      },
      {
        tier: 'tier3',
        outcome: 'matched',
        sourcePointer: 'agent-desk:File/src/app.py',
        targetPointer: 'nexuus-bot:File/src/app.ts',
        evidence: ['src/app.py:1'],
      },
    ],
    exceptions: [
      {
        tier: 'tier1',
        sourceBehaviour: 'one Python helper',
        targetDifference: 'one TypeScript helper',
        reason: 'validation replay exception',
      },
    ],
    trackedBy: [{ number: 42, kind: 'issue' }],
  })
  return `
const answer = JSON.stringify(${answer})
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
}

function withRunner(seam: Seam, stub: ReturnType<typeof createRunnerStub>): NodeJS.ProcessEnv {
  return { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }
}

async function initialize(
  seam: Seam,
): Promise<{ owner: string; validator: string; agent: string }> {
  const init = await runInProcess(seam, [
    'init',
    '--source',
    seam.source,
    '--target',
    seam.target,
    '--owner',
    'acme',
    '--json',
  ])
  expect(init.code, init.stderr).toBe(0)
  const owner = parseJson<{ ownerCredential?: string }>(init).ownerCredential
  if (owner === undefined) throw new Error('init did not print an owner credential')
  const validator = addIdentity({
    registryDir: join(seam.workspace, 'registry'),
    credential: owner,
    id: 'validator',
    kind: 'validation',
  }).credential
  const agent = addIdentity({
    registryDir: join(seam.workspace, 'registry'),
    credential: owner,
    id: 'agent-a',
    kind: 'agent',
  }).credential
  const build = await runInProcess(seam, ['build', '--json'])
  expect(build.code, build.stderr).toBe(0)
  return { owner, validator, agent }
}

describe('validation workspace isolation (D42 blockers)', { timeout: 240_000 }, () => {
  it('shows accepted validation proposals as decided in validation Review and refuses production decisions', async () => {
    const seam = createSeam()
    seams.push(seam)
    const { owner, validator } = await initialize(seam)
    const registryDir = join(seam.workspace, 'registry')
    const itemFile = join(registryDir, 'items', 'F-001.json')
    savePortItem(registryDir, {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Hello capability',
      area: 'greeting',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/app.py'],
      links: [{ targetId: 'nexuus-bot:File/src/app.ts', parity: 'none', provenance: 'parsed' }],
      tickets: [],
      criteria: criteria(),
    })
    const baseBytes = readFileSync(itemFile, 'utf8')
    setWorkspaceClassification(registryDir, 'validation', owner)
    const { server, cookie } = await bootServer(seam)
    const run = await runInProcess(
      seam,
      [
        'run',
        'mapping',
        '--item',
        'F-001',
        '--runner',
        'opencode',
        '--yes',
        '--json',
        '--identity',
        'validator',
        '--identity-credential',
        validator,
      ],
      withRunner(seam, createRunnerStub({ behaviour: mappingBehaviour('F-001') })),
    )
    expect(run.code, run.stderr).toBe(0)
    const payload = lastJson<{ runId: string; proposals: string[] }>(run)
    expect(payload.proposals).toHaveLength(1)
    const key = `${payload.runId}/${payload.proposals[0]}`

    const beforeDecision = await call(
      server,
      cookie,
      'GET',
      '/api/review',
      undefined,
      'validator',
      validator,
    )
    expect(beforeDecision.status).toBe(200)
    const pendingBefore = beforeDecision.json as {
      items: Array<{ key: string }>
      decidedCount: number
    }
    expect(pendingBefore.items.some((entry) => entry.key === key)).toBe(true)
    expect(pendingBefore.decidedCount).toBe(0)

    const accepted = await call(
      server,
      cookie,
      'POST',
      `/api/review/${key}/decide`,
      { action: 'accept' },
      'validator',
      validator,
    )
    expect(accepted.status, accepted.text).toBe(200)
    expect((accepted.json as { decision: string }).decision).toBe('accepted')

    const validationQueue = await call(
      server,
      cookie,
      'GET',
      '/api/review',
      undefined,
      'validator',
      validator,
    )
    expect(validationQueue.status).toBe(200)
    const validationBody = validationQueue.json as {
      items: Array<{ key: string }>
      decidedCount: number
    }
    expect(validationBody.items).toEqual([])
    expect(validationBody.decidedCount).toBe(1)
    const detail = await call(
      server,
      cookie,
      'GET',
      `/api/review/${key}`,
      undefined,
      'validator',
      validator,
    )
    expect(detail.status).toBe(200)
    expect(detail.json).toMatchObject({
      proposal: {
        decision: 'accepted',
        decidedBy: 'validator',
        validationOnly: true,
        gateRecord: { validationOnly: true, identityKind: 'validation' },
      },
    })

    // The validation mapping wrote only the overlay; the base production item
    // bytes stay untouched.
    expect(readFileSync(itemFile, 'utf8')).toBe(baseBytes)
    expect(existsSync(join(registryDir, 'items.validation', 'F-001.json'))).toBe(true)

    setWorkspaceClassification(registryDir, 'production', owner)
    const productionQueue = await call(server, cookie, 'GET', '/api/review')
    expect(productionQueue.status).toBe(200)
    expect((productionQueue.json as { items: unknown[] }).items).toEqual([])
    const productionDetail = await call(server, cookie, 'GET', `/api/review/${key}`)
    expect(productionDetail.status).toBeGreaterThanOrEqual(400)
    const productionDecide = await call(server, cookie, 'POST', `/api/review/${key}/decide`, {
      action: 'accept',
    })
    expect(productionDecide.status).toBeGreaterThanOrEqual(400)
    expect(productionDecide.text).toContain('Unknown proposal')
    expect(readFileSync(itemFile, 'utf8')).toBe(baseBytes)
  })

  it('refuses validation workspace decisions on production proposals hidden from its Review queue', async () => {
    const seam = createSeam()
    seams.push(seam)
    const { owner, validator } = await initialize(seam)
    const registryDir = join(seam.workspace, 'registry')
    savePortItem(registryDir, {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Hello capability',
      area: 'greeting',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/app.py'],
      links: [{ targetId: 'nexuus-bot:File/src/app.ts', parity: 'none', provenance: 'parsed' }],
      tickets: [],
      criteria: criteria(),
    })
    const itemFile = join(registryDir, 'items', 'F-001.json')
    const baseBytes = readFileSync(itemFile, 'utf8')
    const cacheDir = join(seam.workspace, '.atlas')
    const runId = 'production-map'
    writeProposalFixture(cacheDir, {
      runId,
      id: 'P-001',
      kind: 'ports_to',
      createdAt: ISO,
      item: 'F-001',
      content: {
        itemId: 'F-001',
        conformance: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
          tier,
          outcome: 'matched' as const,
          sourcePointer: 'agent-desk:File/src/app.py',
          targetPointer: 'nexuus-bot:File/src/app.ts',
          evidence: ['agent-desk:File/src/app.py'],
        })),
        trackedBy: [],
        flows: [],
      },
    })
    setWorkspaceClassification(registryDir, 'validation', owner)
    const { server, cookie } = await bootServer(seam)
    const queue = await call(
      server,
      cookie,
      'GET',
      '/api/review',
      undefined,
      'validator',
      validator,
    )
    expect(queue.status).toBe(200)
    expect((queue.json as { items: unknown[] }).items).toEqual([])
    const detail = await call(
      server,
      cookie,
      'GET',
      `/api/review/${runId}/P-001`,
      undefined,
      'validator',
      validator,
    )
    expect(detail.status).toBeGreaterThanOrEqual(400)
    const decide = await call(
      server,
      cookie,
      'POST',
      `/api/review/${runId}/P-001/decide`,
      { action: 'accept' },
      'validator',
      validator,
    )
    expect(decide.status).toBeGreaterThanOrEqual(400)
    expect(decide.text).toContain('Unknown proposal')
    const edit = await call(
      server,
      cookie,
      'POST',
      `/api/review/${runId}/P-001/edit`,
      { note: 'cannot edit production proposal in simulation' },
      'validator',
      validator,
    )
    expect(edit.status).toBeGreaterThanOrEqual(400)
    expect(readFileSync(itemFile, 'utf8')).toBe(baseBytes)
  })

  it('isolates a real validation mapping run on a qualified production item and preserves proof bytes, digest and qualification', async () => {
    const seam = createSeam()
    seams.push(seam)
    const { owner, validator } = await initialize(seam)
    const registryDir = join(seam.workspace, 'registry')
    const baseProof = qualifyProductProofWrite({
      registryDir,
      itemId: 'F-001',
      proof: matchedProof(),
      actor: 'owner',
    })
    savePortItem(registryDir, {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Hello capability',
      area: 'greeting',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/app.py'],
      links: [{ targetId: 'nexuus-bot:File/src/app.ts', parity: 'none', provenance: 'parsed' }],
      tickets: [],
      criteria: criteria(),
      proof: baseProof,
    })
    const itemFile = join(registryDir, 'items', 'F-001.json')
    const journalFile = join(registryDir, 'proof-qualifications.json')
    const baseBytes = readFileSync(itemFile, 'utf8')
    const journalBytes = readFileSync(journalFile, 'utf8')
    const baseDigest = proofDigest(baseProof)
    expect(proofQualificationBlockers(registryDir, 'F-001', baseProof)).toEqual([])
    setWorkspaceClassification(registryDir, 'validation', owner)
    const { server, cookie } = await bootServer(seam)
    const run = await runInProcess(
      seam,
      [
        'run',
        'mapping',
        '--item',
        'F-001',
        '--runner',
        'opencode',
        '--yes',
        '--json',
        '--identity',
        'validator',
        '--identity-credential',
        validator,
      ],
      withRunner(seam, createRunnerStub({ behaviour: mappingBehaviour('F-001') })),
    )
    expect(run.code, run.stderr).toBe(0)
    const payload = lastJson<{ runId: string; proposals: string[] }>(run)
    const key = `${payload.runId}/${payload.proposals[0]}`
    const proposalPath = join(
      seam.workspace,
      '.atlas',
      'proposals',
      'ports_to',
      payload.runId,
      `${payload.proposals[0]}.json`,
    )
    const proposal = JSON.parse(readFileSync(proposalPath, 'utf8')) as {
      validationOnly?: boolean
    }
    expect(proposal.validationOnly).toBe(true)

    const accepted = await call(
      server,
      cookie,
      'POST',
      `/api/review/${key}/decide`,
      { action: 'accept' },
      'validator',
      validator,
    )
    expect(accepted.status, accepted.text).toBe(200)
    // A second validation mapping carries a validation exception; it must live
    // only in the validation overlay and never alter the base proof digest.
    writeProposalFixture(join(seam.workspace, '.atlas'), {
      runId: 'validation-map-exception',
      id: 'P-001',
      kind: 'ports_to',
      createdAt: ISO,
      item: 'F-001',
      validationOnly: true,
      content: {
        itemId: 'F-001',
        conformance: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
          tier,
          outcome: tier === 'tier1' ? ('excepted' as const) : ('matched' as const),
          sourcePointer: 'agent-desk:File/src/app.py',
          targetPointer: 'nexuus-bot:File/src/app.ts',
          evidence: ['agent-desk:File/src/app.py'],
        })),
        exceptions: [
          {
            tier: 'tier1',
            sourceBehaviour: 'one Python helper',
            targetDifference: 'one TypeScript helper',
            reason: 'validation replay exception',
          },
        ],
        trackedBy: [],
        flows: [],
      },
    })
    const exceptionDecision = await call(
      server,
      cookie,
      'POST',
      '/api/review/validation-map-exception/P-001/decide',
      { action: 'accept' },
      'validator',
      validator,
    )
    expect(exceptionDecision.status, exceptionDecision.text).toBe(200)
    const validationItem = findPortItem(registryDir, 'F-001')
    expect(validationItem?.validationOnly).toBe(true)
    expect(validationItem?.proof?.validationOnly).toBe(true)
    expect(
      validationItem?.proof?.exceptions.some(
        (exception) =>
          exception.targetDifference === 'one TypeScript helper' &&
          exception.validationOnly === true,
      ),
    ).toBe(true)
    expect(validationItem?.tickets).toContainEqual(
      expect.objectContaining({ number: 42, kind: 'issue', validationOnly: true }),
    )
    // Base production item and qualification journal are byte-identical.
    expect(readFileSync(itemFile, 'utf8')).toBe(baseBytes)
    expect(readFileSync(journalFile, 'utf8')).toBe(journalBytes)

    setWorkspaceClassification(registryDir, 'production', owner)
    expect(readFileSync(itemFile, 'utf8')).toBe(baseBytes)
    expect(readFileSync(journalFile, 'utf8')).toBe(journalBytes)
    const productionItem = findPortItem(registryDir, 'F-001')
    expect(productionItem?.validationOnly).toBeUndefined()
    expect(proofDigest(productionItem?.proof as never)).toBe(baseDigest)
    expect(productionItem?.proof?.exceptions).toEqual([])
    expect(productionItem?.tickets).toEqual([])
    expect(
      proofQualificationBlockers(registryDir, 'F-001', productionItem?.proof as never),
    ).toEqual([])
    expect(registryProofAssessment(registryDir, productionItem as never).blockers).toEqual([])
    expect(existsSync(join(registryDir, 'items.validation', 'F-001.json'))).toBe(true)
  })

  it('marks an agent return in a validation workspace validation-only and never seals production qualification', async () => {
    const seam = createSeam()
    seams.push(seam)
    const { owner, agent } = await initialize(seam)
    const registryDir = join(seam.workspace, 'registry')
    savePortItem(registryDir, {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Hello capability',
      area: 'greeting',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/app.py'],
      links: [],
      tickets: [],
      criteria: criteria(),
    })
    const queueFile = join(registryDir, 'queue.json')
    writeFileSync(
      queueFile,
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            itemId: 'F-001',
            queuedAt: ISO,
            state: 'assigned',
            jobSheet: {
              itemId: 'F-001',
              title: 'Hello capability',
              area: 'greeting',
              revision: 1,
              generatedAt: ISO,
              criteriaRevision: 1,
              sourcePointers: [],
              behaviourToPreserve: [],
              targetConventions: [],
              doneMeaning: [],
              approvedExceptions: [],
              advisorDispositions: [],
            },
            assignment: {
              agentId: 'agent-a',
              assignedAt: ISO,
              targetPath: seam.target,
              sourcePath: seam.source,
            },
          },
        ],
      }),
    )
    const itemFile = join(registryDir, 'items', 'F-001.json')
    const baseBytes = readFileSync(itemFile, 'utf8')
    const queueBytes = readFileSync(queueFile, 'utf8')
    const journalFile = join(registryDir, 'proof-qualifications.json')
    setWorkspaceClassification(registryDir, 'validation', owner)
    const { server, cookie } = await bootServer(seam)
    const returned = await call(
      server,
      cookie,
      'POST',
      '/api/board/F-001/return',
      { by: 'agent-a', proof: matchedProof(), expectedCriteriaRevision: 1 },
      'agent-a',
      agent,
    )
    expect(returned.status, returned.text).toBe(200)
    const validationItem = findPortItem(registryDir, 'F-001')
    expect(validationItem?.proof?.validationOnly).toBe(true)
    expect(validationItem?.proof?.qualification).toBeUndefined()
    expect(existsSync(journalFile)).toBe(false)
    expect(readFileSync(itemFile, 'utf8')).toBe(baseBytes)
    expect(readFileSync(queueFile, 'utf8')).toBe(queueBytes)
    expect(existsSync(join(registryDir, 'items.validation', 'F-001.json'))).toBe(true)

    setWorkspaceClassification(registryDir, 'production', owner)
    expect(readFileSync(itemFile, 'utf8')).toBe(baseBytes)
    expect(existsSync(journalFile)).toBe(false)
    const productionItem = findPortItem(registryDir, 'F-001')
    expect(productionItem?.proof).toBeUndefined()
    expect(registryProofAssessment(registryDir, productionItem as never).blockers).toEqual([])
  })
})
