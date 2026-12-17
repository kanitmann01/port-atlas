import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sha256Hex } from '../core/acceptance/specification.ts'
import { loadDiscoveryRecords } from '../core/discovery/store.ts'
import { computeTreeHash } from '../core/porting/prove.ts'
import { findPortItem } from '../core/registry/items.ts'
import { writeProposalFixture } from '../core/review/fixture.test-utils.ts'
import { listScopePlans } from '../core/scope-plan/service.ts'
import { loadWorkspace } from '../core/workspace/config.ts'
import { createServerApp, type ServerApp } from '../server/app.ts'
import type { DiscoveryRecord } from '../shared/discovery.ts'
import type { ScopePlanCreation } from '../shared/scope-plan.ts'
import { createRunnerStub } from '../swarm/stub.test-utils.ts'
import {
  type CommandResult,
  createSeam,
  git,
  parseJson,
  runInProcess,
  type Seam,
} from './seam.test-utils.ts'

const ISO = '2026-12-17T00:00:00.000Z'
const ORIGIN = 'http://127.0.0.1:4398'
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

function withRunner(seam: Seam, stub: ReturnType<typeof createRunnerStub>): NodeJS.ProcessEnv {
  return { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }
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
  let json: unknown = null
  try {
    json = await response.json()
  } catch {
    json = null
  }
  return { status: response.status, json }
}

const SOURCE_FILES: Record<string, string> = {
  'src/expenses/list.ts':
    "router.get('/expenses', listExpenses)\nexport function listExpenses() { return 1 }\n",
  'src/expenses/archive.ts':
    "router.get('/expenses/archive', listArchive)\nexport function listArchive() { return 2 }\n",
}

const TARGET_FILES: Record<string, string> = {
  'src/app.ts': "export function app(): string {\n  return 'target'\n}\n",
}

function criteriaBehaviour(file: string): string {
  return `
const answer = JSON.stringify({ entries: [{ tier: 'tier2', currentBehaviour: 'returns the expense value', expectedBehaviour: 'returns the expense value', evidence: [${JSON.stringify(`${file}:1`)}] }], rationale: 'Read from the pinned source slice.' })
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
}

function advisorBehaviour(noteId: string): string {
  return `
const answer = JSON.stringify({ notes: [{ id: ${JSON.stringify(noteId)}, text: 'Watch the expense value boundary' }] })
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 40, output: 10 } } }))
`
}

function portBehaviour(): string {
  return `
const { writeFileSync } = require('node:fs')
const { basename } = require('node:path')
const item = basename(process.cwd())
writeFileSync('src/ported.ts', 'export const value = 1\\nexport const item = ' + JSON.stringify(item) + '\\nexport const total = value + value + value\\n')
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }))
`
}

describe('validation workspace complete workflow simulation (D42)', { timeout: 240_000 }, () => {
  it('runs discovery, scope, proposals, queue, port/prove/verify/absorption and isolates reclassification', async () => {
    const seam = createSeam({ sourceFiles: SOURCE_FILES, targetFiles: TARGET_FILES })
    seams.push(seam)
    const registryDir = join(seam.workspace, 'registry')
    const cacheDir = join(seam.workspace, '.atlas')
    const targetHeadBefore = git(seam.target, 'rev-parse', 'HEAD')
    const targetStatusBefore = git(seam.target, 'status', '--porcelain')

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
    const ownerCredential = parseJson<{ ownerCredential?: string }>(init).ownerCredential
    if (ownerCredential === undefined) throw new Error('init did not print an owner credential')

    const validatorAdded = await runInProcess(seam, [
      'identity',
      'add',
      '--id',
      'validator',
      '--kind',
      'validation',
      '--identity-credential',
      ownerCredential,
      '--json',
    ])
    expect(validatorAdded.code, validatorAdded.stderr).toBe(0)
    const validatorCredential = parseJson<{ credential: string }>(validatorAdded).credential
    const verifierAdded = await runInProcess(seam, [
      'identity',
      'add',
      '--id',
      'verifier-1',
      '--kind',
      'verifier',
      '--identity-credential',
      ownerCredential,
      '--json',
    ])
    expect(verifierAdded.code, verifierAdded.stderr).toBe(0)
    const verifierCredential = parseJson<{ credential: string }>(verifierAdded).credential
    const classified = await runInProcess(seam, [
      'identity',
      'classify',
      '--workspace',
      'validation',
      '--identity-credential',
      ownerCredential,
      '--json',
    ])
    expect(classified.code, classified.stderr).toBe(0)

    const validateScript = join(seam.root, 'validate.cjs')
    writeFileSync(validateScript, "console.log('validate ok')\n")
    const passScript = join(seam.root, 'pass.cjs')
    writeFileSync(
      passScript,
      "console.log('# pass 1');\nconsole.log('# fail 0');\nconsole.log('# skipped 0')\n",
    )
    const configPath = join(seam.workspace, 'atlas.config.json')
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
    config.porting = {
      authoritativeImplementation: {
        sources: { include: ['src/**/*.ts'], exclude: ['src/**/*.test.ts'] },
        validationCommands: [{ id: 'validate', argv: [process.execPath, validateScript] }],
        generatedArtifacts: [],
        runtimeTwins: { patterns: ['**/*.js'] },
      },
    }
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)

    const build = await runInProcess(seam, ['build', '--json'])
    expect(build.code, build.stderr).toBe(0)
    const sourceCommit = git(seam.source, 'rev-parse', 'HEAD')

    const discovered = await runInProcess(seam, [
      'discover',
      '--no-ai',
      '--identity',
      'validator',
      '--identity-credential',
      validatorCredential,
      '--json',
    ])
    expect(discovered.code, discovered.stderr).toBe(0)
    const discoveryRecord = parseJson<DiscoveryRecord>(discovered)
    expect(discoveryRecord.validationOnly).toBe(true)
    const capability = discoveryRecord.capabilities.find((entry) =>
      entry.structuralKeys.includes('expenses'),
    )
    if (capability === undefined) throw new Error('expenses capability missing')

    const preview = await runInProcess(seam, [
      'scope',
      'preview',
      '--capability',
      capability.id,
      '--json',
    ])
    expect(preview.code, preview.stderr).toBe(0)
    const previewJson = parseJson<{ preview: { planId: string; includedUnitIds: string[] } }>(
      preview,
    ).preview
    expect(previewJson.includedUnitIds).toHaveLength(2)

    const amend = await runInProcess(seam, [
      'scope',
      'amend',
      '--capability',
      capability.id,
      '--identity',
      'validator',
      '--identity-credential',
      validatorCredential,
      '--json',
    ])
    expect(amend.code, amend.stderr).toBe(0)
    const validationRevision = parseJson<{
      revision: { planId: string; provenance: { author: Record<string, unknown> } }
    }>(amend).revision
    expect(validationRevision.provenance.author).toMatchObject({
      identityId: 'validator',
      identityKind: 'validation',
      validationOnly: true,
      workspaceClassification: 'validation',
    })
    const approvePlan = await runInProcess(seam, [
      'scope',
      'approve',
      '--plan',
      validationRevision.planId,
      '--revision',
      '1',
      '--identity',
      'validator',
      '--identity-credential',
      validatorCredential,
      '--json',
    ])
    expect(approvePlan.code, approvePlan.stderr).toBe(0)
    const createPlan = await runInProcess(seam, [
      'scope',
      'create',
      '--plan',
      validationRevision.planId,
      '--revision',
      '1',
      '--identity',
      'validator',
      '--identity-credential',
      validatorCredential,
      '--json',
    ])
    expect(createPlan.code, createPlan.stderr).toBe(0)
    const creation = parseJson<{ creation: ScopePlanCreation }>(createPlan).creation
    expect(creation.createdItemIds).toHaveLength(2)
    expect(existsSync(join(registryDir, 'scope-plans.validation.json'))).toBe(true)
    expect(existsSync(join(registryDir, 'scope-plans.json'))).toBe(false)
    const itemByFile = new Map(creation.items.map((entry) => [entry.file, entry.itemId]))
    const itemIds = [...new Set(creation.items.map((entry) => entry.itemId))]
    expect(itemIds).toHaveLength(2)
    for (const id of itemIds) {
      const item = findPortItem(registryDir, id)
      expect(item?.validationOnly).toBe(true)
      expect(item?.gateRecord).toMatchObject({
        validationOnly: true,
        identityKind: 'validation',
        workspaceClassification: 'validation',
      })
    }

    const { server, cookie } = await bootServer(seam)
    const criteriaIdByItem = new Map<string, string>()
    const suiteDirByName = new Map<string, string>()

    for (const itemId of itemIds) {
      const file =
        [...itemByFile.entries()].find(([, candidate]) => candidate === itemId)?.[0] ?? ''
      expect(file).not.toBe('')

      const criteriaStub = createRunnerStub({ behaviour: criteriaBehaviour(file) })
      const criteriaRun = await runInProcess(
        seam,
        [
          'run',
          'criteria-draft',
          '--item',
          itemId,
          '--runner',
          'opencode',
          '--yes',
          '--json',
          '--identity',
          'validator',
          '--identity-credential',
          validatorCredential,
        ],
        withRunner(seam, criteriaStub),
      )
      expect(criteriaRun.code, criteriaRun.stderr).toBe(0)
      const criteriaPayload = lastJson<{ runId: string; proposals: string[] }>(criteriaRun)
      expect(criteriaPayload.proposals).toHaveLength(1)
      const criteriaProposalKey = `${criteriaPayload.runId}/${criteriaPayload.proposals[0]}`
      const criteriaAccept = await call(
        server,
        cookie,
        'POST',
        `/api/review/${criteriaProposalKey}/decide`,
        { action: 'accept' },
        'validator',
        validatorCredential,
      )
      expect(criteriaAccept.status, JSON.stringify(criteriaAccept.json)).toBe(200)
      expect(
        (criteriaAccept.json as { criteriaDrafted: { itemId: string; revision: number } })
          .criteriaDrafted,
      ).toEqual({ itemId, revision: 1 })

      const noteId = `note-swarm-${itemId}`
      const advisorStub = createRunnerStub({ behaviour: advisorBehaviour(noteId) })
      const advisorRun = await runInProcess(
        seam,
        [
          'run',
          'advisor',
          '--item',
          itemId,
          '--runner',
          'opencode',
          '--yes',
          '--json',
          '--identity',
          'validator',
          '--identity-credential',
          validatorCredential,
        ],
        withRunner(seam, advisorStub),
      )
      expect(advisorRun.code, advisorRun.stderr).toBe(0)
      const advisorPayload = lastJson<{ runId: string; proposals: string[] }>(advisorRun)
      const advisorProposalKey = `${advisorPayload.runId}/${advisorPayload.proposals[0]}`
      const advisorAccept = await call(
        server,
        cookie,
        'POST',
        `/api/review/${advisorProposalKey}/decide`,
        { action: 'accept' },
        'validator',
        validatorCredential,
      )
      expect(advisorAccept.status, JSON.stringify(advisorAccept.json)).toBe(200)
      expect(
        (advisorAccept.json as { advisorNotesAttached: string[] }).advisorNotesAttached,
      ).toContain(noteId)

      const criteriaRead = await call(server, cookie, 'GET', `/api/items/${itemId}/criteria`)
      expect(criteriaRead.status).toBe(200)
      const criteriaBody = criteriaRead.json as {
        criteria: { revision: number; entries: Array<{ id: string }> }
      }
      expect(criteriaBody.criteria.revision).toBe(2)
      const criterionId = criteriaBody.criteria.entries[0]?.id ?? ''
      criteriaIdByItem.set(itemId, criterionId)
      const waived = await call(
        server,
        cookie,
        'POST',
        `/api/items/${itemId}/criteria/notes/${noteId}/waive`,
        { expectedRevision: 2, by: 'validator', reason: 'covered in acceptance suite' },
        'validator',
        validatorCredential,
      )
      expect(waived.status, JSON.stringify(waived.json)).toBe(200)
      const approved = await call(
        server,
        cookie,
        'POST',
        `/api/items/${itemId}/criteria/approve`,
        { expectedRevision: 3, by: 'validator' },
        'validator',
        validatorCredential,
      )
      expect(approved.status, JSON.stringify(approved.json)).toBe(200)
      expect((approved.json as { gate: { passes: boolean } }).gate.passes).toBe(true)

      writeProposalFixture(cacheDir, {
        runId: `validation-map-${itemId}`,
        id: 'P-001',
        kind: 'ports_to',
        createdAt: ISO,
        item: itemId,
        validationOnly: true,
        content: {
          itemId,
          conformance: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
            tier,
            outcome: 'matched' as const,
            sourcePointer: `agent-desk:File/${file}`,
            targetPointer: 'nexuus-bot:File/src/app.ts',
            evidence: [`agent-desk:File/${file}`],
          })),
          trackedBy: [],
          flows: [],
        },
      })
      const mappingAccept = await call(
        server,
        cookie,
        'POST',
        `/api/review/validation-map-${itemId}/P-001/decide`,
        { action: 'accept' },
        'validator',
        validatorCredential,
      )
      expect(mappingAccept.status, JSON.stringify(mappingAccept.json)).toBe(200)
      expect((mappingAccept.json as { conformanceItemIds: string[] }).conformanceItemIds).toContain(
        itemId,
      )

      const enqueued = await call(
        server,
        cookie,
        'POST',
        `/api/queue/${itemId}/enqueue`,
        {},
        'validator',
        validatorCredential,
      )
      expect(enqueued.status, JSON.stringify(enqueued.json)).toBe(200)
      expect((enqueued.json as { validationOnly?: boolean }).validationOnly).toBe(true)
      const assigned = await call(
        server,
        cookie,
        'POST',
        `/api/queue/${itemId}/assign`,
        { agentId: 'validator', concurrencyLimit: 2 },
        'validator',
        validatorCredential,
      )
      expect(assigned.status, JSON.stringify(assigned.json)).toBe(200)
      expect(
        (assigned.json as { handOff: { validationOnly?: boolean } }).handOff.validationOnly,
      ).toBe(true)
      expect(existsSync(join(registryDir, 'queue.json'))).toBe(false)

      const portStub = createRunnerStub({ names: ['codex'], behaviour: portBehaviour() })
      const ported = await runInProcess(
        seam,
        [
          'run',
          'port',
          '--item',
          itemId,
          '--runner',
          'codex',
          '--identity-credential',
          validatorCredential,
          '--json',
        ],
        withRunner(seam, portStub),
      )
      expect(ported.code, ported.stderr).toBe(0)
      const portJson = parseJson<{ outcome: string; validationOnly?: boolean }>(ported)
      expect(portJson.outcome).toBe('succeeded')
      expect(portJson.validationOnly).toBe(true)
      expect(git(seam.target, 'rev-parse', 'HEAD')).toBe(targetHeadBefore)

      const proven = await runInProcess(seam, [
        'run',
        'prove',
        '--item',
        itemId,
        '--test-command',
        process.execPath,
        '--test-command',
        passScript,
        '--identity-credential',
        validatorCredential,
        '--json',
      ])
      expect(proven.code, proven.stderr).toBe(0)
      const proveJson = parseJson<{ outcome: string; validationOnly?: boolean }>(proven)
      expect(proveJson.outcome).toBe('passed')
      expect(proveJson.validationOnly).toBe(true)
      expect(findPortItem(registryDir, itemId)?.proof?.validationOnly).toBe(true)

      const sourceExportFile = join(
        cacheDir,
        'repos',
        'agent-desk',
        sourceCommit,
        ...file.split('/'),
      )
      const sourceHash = sha256Hex(readFileSync(sourceExportFile))
      const specPath = join(seam.root, `spec-${itemId}.json`)
      writeFileSync(
        specPath,
        `${JSON.stringify(
          {
            schemaVersion: 1,
            itemId,
            revision: 1,
            criteriaRevision: 3,
            summary: 'expense value behaviour',
            sourceEvidence: [
              {
                pointer: `agent-desk:File/${file}`,
                path: file,
                sha256: sourceHash,
                commit: sourceCommit,
              },
            ],
            expectedBehaviours: [
              {
                criterionId,
                behaviour: 'returns the expense value',
                derivation: 'source-derived',
                sourceEvidence: [`agent-desk:File/${file}`],
              },
            ],
            referenceFixtures: [],
            materialDecisions: [],
            escalations: [],
          },
          null,
          2,
        )}\n`,
      )
      const drafted = await runInProcess(seam, [
        'acceptance',
        'spec-draft',
        '--item',
        itemId,
        '--file',
        specPath,
        '--identity',
        'verifier-1',
        '--identity-credential',
        verifierCredential,
        '--json',
      ])
      expect(drafted.code, drafted.stderr).toBe(0)
      expect(parseJson<{ validationOnly?: boolean }>(drafted).validationOnly).toBe(true)
      const approvedSpec = await runInProcess(seam, [
        'acceptance',
        'spec-approve',
        '--item',
        itemId,
        '--revision',
        '1',
        '--identity',
        'validator',
        '--identity-credential',
        validatorCredential,
        '--json',
      ])
      expect(approvedSpec.code, approvedSpec.stderr).toBe(0)
      const frozen = await runInProcess(seam, [
        'acceptance',
        'spec-freeze',
        '--item',
        itemId,
        '--revision',
        '1',
        '--identity',
        'verifier-1',
        '--identity-credential',
        verifierCredential,
        '--json',
      ])
      expect(frozen.code, frozen.stderr).toBe(0)
      expect(parseJson<{ validationOnly?: boolean }>(frozen).validationOnly).toBe(true)

      const suiteId = `SUITE-${itemId}`
      const suiteDir = join(seam.root, suiteId)
      mkdirSync(suiteDir, { recursive: true })
      suiteDirByName.set(suiteId, suiteDir)
      writeFileSync(
        join(suiteDir, 'check.cjs'),
        `const { readFileSync } = require('node:fs')
const source = readFileSync('src/ported.ts', 'utf8')
if (!source.includes('value')) process.exit(2)
console.log('ok')
`,
      )
      writeFileSync(
        join(suiteDir, 'suite.json'),
        `${JSON.stringify(
          {
            title: `Acceptance suite ${itemId}`,
            scope: { items: [{ itemId, criteriaRevision: 3 }] },
            cases: [
              {
                id: `case-${itemId}`,
                kind: 'positive',
                criterionRefs: [{ itemId, criterionId }],
                command: [process.execPath, '{suiteFiles}/check.cjs'],
              },
            ],
          },
          null,
          2,
        )}\n`,
      )
      const authored = await runInProcess(seam, [
        'acceptance',
        'suite-author',
        '--suite',
        suiteId,
        '--from',
        suiteDir,
        '--identity',
        'verifier-1',
        '--identity-credential',
        verifierCredential,
        '--json',
      ])
      expect(authored.code, authored.stderr).toBe(0)
      expect(
        parseJson<{ manifest: { validationOnly?: boolean } }>(authored).manifest.validationOnly,
      ).toBe(true)
      expect(
        existsSync(
          join(registryDir, 'acceptance.validation', 'suites', suiteId, 'v1', 'suite.json'),
        ),
      ).toBe(true)
      expect(
        existsSync(join(registryDir, 'acceptance', 'suites', suiteId, 'v1', 'suite.json')),
      ).toBe(false)

      const verified = await runInProcess(seam, [
        'run',
        'verify',
        '--item',
        itemId,
        '--suite',
        suiteId,
        '--identity',
        'verifier-1',
        '--identity-credential',
        verifierCredential,
        '--json',
      ])
      expect(verified.code, verified.stderr).toBe(0)
      const verifyJson = parseJson<{
        outcome: string
        validationOnly?: boolean
        evidence: { validationOnly?: boolean; sourceEquivalence: string }
      }>(verified)
      expect(verifyJson.outcome).toBe('passed')
      expect(verifyJson.validationOnly).toBe(true)
      expect(verifyJson.evidence.validationOnly).toBe(true)
      expect(findPortItem(registryDir, itemId)?.proof?.independentAcceptance?.validationOnly).toBe(
        true,
      )

      const promoted = await runInProcess(seam, [
        'run',
        'promote',
        '--item',
        itemId,
        '--identity',
        'validator',
        '--identity-credential',
        validatorCredential,
        '--json',
      ])
      expect(promoted.code, promoted.stderr).toBe(0)
      const promoteJson = parseJson<{
        simulated?: boolean
        validationOnly?: boolean
        targetHeadBefore: string
        targetHeadAfter: string
        commit: string
        worktreePath: string
      }>(promoted)
      expect(promoteJson.simulated).toBe(true)
      expect(promoteJson.validationOnly).toBe(true)
      expect(promoteJson.targetHeadAfter).toBe(promoteJson.targetHeadBefore)
      expect(git(seam.target, 'rev-parse', 'HEAD')).toBe(targetHeadBefore)

      const verifyAfterPromote = await runInProcess(seam, [
        'run',
        'verify',
        '--item',
        itemId,
        '--suite',
        suiteId,
        '--identity',
        'verifier-1',
        '--identity-credential',
        verifierCredential,
        '--json',
      ])
      expect(verifyAfterPromote.code, verifyAfterPromote.stderr).toBe(0)
      const afterPromoteJson = parseJson<{
        outcome: string
        validationOnly?: boolean
        evidence: {
          target: {
            portingRunId: string
            baseCommit: string
            headCommit: string
            treeHash: string
          }
        }
      }>(verifyAfterPromote)
      expect(afterPromoteJson.outcome).toBe('passed')
      expect(afterPromoteJson.validationOnly).toBe(true)
      expect(afterPromoteJson.evidence.target.headCommit).toBe(promoteJson.commit)
      expect(afterPromoteJson.evidence.target.treeHash).toBe(
        computeTreeHash(promoteJson.worktreePath, afterPromoteJson.evidence.target.baseCommit),
      )

      const portedPath = join(promoteJson.worktreePath, 'src', 'ported.ts')
      writeFileSync(portedPath, `${readFileSync(portedPath, 'utf8')}\n// drifted after promote\n`)
      const mismatched = await runInProcess(seam, [
        'run',
        'verify',
        '--item',
        itemId,
        '--suite',
        suiteId,
        '--identity',
        'verifier-1',
        '--identity-credential',
        verifierCredential,
        '--json',
      ])
      expect(mismatched.code).toBe(1)
      expect(mismatched.stderr).toContain('ATLAS_ACCEPTANCE_TARGET_MISMATCH')
      git(promoteJson.worktreePath, 'checkout', '--', 'src/ported.ts')

      const statusBeforeConfirm = await runInProcess(seam, ['status', '--item', itemId, '--json'])
      expect(statusBeforeConfirm.code, statusBeforeConfirm.stderr).toBe(0)
      const factsBefore = parseJson<{ item: { proofDigest: string } }>(statusBeforeConfirm).item
      expect(factsBefore.proofDigest).toMatch(/^[0-9a-f]{64}$/)
      const confirmed = await runInProcess(seam, [
        'item',
        'confirm-done',
        itemId,
        '--proof-digest',
        factsBefore.proofDigest,
        '--identity',
        'validator',
        '--identity-credential',
        validatorCredential,
        '--json',
      ])
      expect(confirmed.code, confirmed.stderr).toBe(0)
      const statusAfter = await runInProcess(seam, ['status', '--item', itemId, '--json'])
      expect(statusAfter.code, statusAfter.stderr).toBe(0)
      const factsAfter = parseJson<{
        item: { status: string; boardColumn: string | null; criteriaGatePassed: boolean }
      }>(statusAfter).item
      expect(factsAfter.status).toBe('verified')
      expect(factsAfter.boardColumn).toBe('done')
      expect(factsAfter.criteriaGatePassed).toBe(true)
    }

    const [absorbingId, absorbedId] = itemIds as [string, string]
    const absorbingStatus = await runInProcess(seam, ['status', '--item', absorbingId, '--json'])
    expect(absorbingStatus.code, absorbingStatus.stderr).toBe(0)
    const absorbingFacts = parseJson<{
      item: {
        proofDigest: string
        proof: {
          authoritativeValidation: {
            implementationRevision: {
              portingRunId: string
              branch: string
              baseCommit: string
              headCommit: string
              treeHash: string
            }
          }
          behaviourChecks: Array<{ name: string; evidence: string }>
        }
      }
    }>(absorbingStatus).item
    const implementation = absorbingFacts.proof.authoritativeValidation.implementationRevision
    const check = absorbingFacts.proof.behaviourChecks[0]
    if (check === undefined) throw new Error('absorbing proof check missing')
    const absorbingCriterion = criteriaIdByItem.get(absorbingId) ?? ''
    const absorbedCriterion = criteriaIdByItem.get(absorbedId) ?? ''
    const absorptionFile = join(seam.root, 'absorption.json')
    writeFileSync(
      absorptionFile,
      `${JSON.stringify(
        {
          targetRevision: {
            portingRunId: implementation.portingRunId,
            branch: implementation.branch,
            baseCommit: implementation.baseCommit,
            headCommit: implementation.headCommit,
            treeHash: implementation.treeHash,
          },
          proofDigest: absorbingFacts.proofDigest,
          criteria: [
            {
              criterionId: absorbedCriterion,
              coveredBy: [
                {
                  criterionId: absorbingCriterion,
                  checkNames: [check.name],
                  evidence: [check.evidence],
                },
              ],
            },
          ],
        },
        null,
        2,
      )}\n`,
    )
    const absorbed = await runInProcess(seam, [
      'item',
      'absorb',
      absorbedId,
      '--absorbing',
      absorbingId,
      '--file',
      absorptionFile,
      '--decision',
      'ADR-VALIDATION-ABSORB',
      '--identity',
      'validator',
      '--identity-credential',
      validatorCredential,
      '--json',
    ])
    expect(absorbed.code, absorbed.stderr).toBe(0)
    expect(
      parseJson<{ absorbedBy: { validationOnly?: boolean } }>(absorbed).absorbedBy.validationOnly,
    ).toBe(true)
    const disposed = await runInProcess(seam, [
      'item',
      'dispose-absorbed',
      absorbedId,
      '--decision',
      'ADR-VALIDATION-DISPOSE',
      '--identity',
      'validator',
      '--identity-credential',
      validatorCredential,
      '--json',
    ])
    expect(disposed.code, disposed.stderr).toBe(0)
    const absorbedStatus = await runInProcess(seam, ['status', '--item', absorbedId, '--json'])
    expect(absorbedStatus.code, absorbedStatus.stderr).toBe(0)
    const absorbedFacts = parseJson<{
      item: {
        status: string
        absorption: {
          disposed: boolean
          complete: boolean
          validationOnly?: boolean
          gateRecord?: { validationOnly?: boolean }
        }
      }
    }>(absorbedStatus).item
    expect(absorbedFacts.status).toBe('skipped')
    expect(absorbedFacts.absorption.disposed).toBe(true)
    expect(absorbedFacts.absorption.complete).toBe(true)
    expect(absorbedFacts.absorption.gateRecord?.validationOnly).toBe(true)

    // Validation-identity swarm retry simulation.
    const brokenStub = createRunnerStub({
      behaviour: `console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: JSON.stringify({ types: 'broken' }) } }))\n`,
    })
    const broken = await runInProcess(
      seam,
      [
        'run',
        'ontology',
        '--runner',
        'opencode',
        '--yes',
        '--json',
        '--identity',
        'validator',
        '--identity-credential',
        validatorCredential,
      ],
      withRunner(seam, brokenStub),
    )
    expect(broken.code).toBe(1)
    const jobsAfterFail = await call(
      server,
      cookie,
      'GET',
      '/api/jobs',
      undefined,
      'validator',
      validatorCredential,
    )
    expect(jobsAfterFail.status).toBe(200)
    const failedJobs = (jobsAfterFail.json as { jobs: Array<Record<string, unknown>> }).jobs
    const failedSwarm = failedJobs.find((job) => job.type === 'swarm' && job.task === 'ontology')
    if (failedSwarm === undefined) throw new Error('failed swarm job missing')
    expect(failedSwarm.validationOnly).toBe(true)
    expect(['failed', 'partial']).toContain(failedSwarm.state)
    const cancelTerminal = await call(
      server,
      cookie,
      'POST',
      `/api/jobs/${String(failedSwarm.id)}/cancel`,
      {},
      'validator',
      validatorCredential,
    )
    expect(cancelTerminal.status).toBe(200)

    const goodStub = createRunnerStub({
      behaviour: `console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: JSON.stringify({ types: [{ name: 'Screen', definition: 'A product surface' }], relations: [] }) } }))\nconsole.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))\n`,
    })
    const retried = await runInProcess(
      seam,
      [
        'run',
        'retry',
        '--job',
        String(failedSwarm.id),
        '--runner',
        'opencode',
        '--yes',
        '--json',
        '--identity',
        'validator',
        '--identity-credential',
        validatorCredential,
      ],
      withRunner(seam, goodStub),
    )
    expect(retried.code, retried.stderr).toBe(0)
    const retryPayload = lastJson<{ jobId?: string; retryOf?: string }>(retried)
    expect(retryPayload.retryOf).toBe(String(failedSwarm.id))
    const jobsAfterRetry = await call(
      server,
      cookie,
      'GET',
      '/api/jobs',
      undefined,
      'validator',
      validatorCredential,
    )
    const retriedJob = (jobsAfterRetry.json as { jobs: Array<Record<string, unknown>> }).jobs.find(
      (job) => job.parentJobId === failedSwarm.id,
    )
    expect(retriedJob?.validationOnly).toBe(true)
    expect(retriedJob?.state).toBe('succeeded')

    // Reclassification to production hides every validation-only record.
    const reclassified = await runInProcess(seam, [
      'identity',
      'classify',
      '--workspace',
      'production',
      '--identity-credential',
      ownerCredential,
      '--json',
    ])
    expect(reclassified.code, reclassified.stderr).toBe(0)

    const productionBoard = await call(server, cookie, 'GET', '/api/board')
    expect(productionBoard.status).toBe(200)
    expect((productionBoard.json as { rows: unknown[] }).rows).toEqual([])
    const productionItems = await call(server, cookie, 'GET', '/api/items')
    expect((productionItems.json as { items: unknown[] }).items).toEqual([])
    const productionQueue = await call(server, cookie, 'GET', '/api/queue')
    expect((productionQueue.json as { entries: unknown[] }).entries).toEqual([])
    const productionDiscovery = await call(server, cookie, 'GET', '/api/discovery')
    expect((productionDiscovery.json as { latest: unknown; records: unknown[] }).latest).toBeNull()
    expect((productionDiscovery.json as { records: unknown[] }).records).toEqual([])
    const productionScopes = await call(server, cookie, 'GET', '/api/scope-plans')
    expect((productionScopes.json as { plans: unknown[] }).plans).toEqual([])
    const productionJobs = await call(server, cookie, 'GET', '/api/jobs')
    expect((productionJobs.json as { jobs: unknown[] }).jobs).toEqual([])
    const productionItem = await call(server, cookie, 'GET', `/api/items/${absorbingId}`)
    expect(productionItem.status).toBe(404)
    const productionReview = await call(server, cookie, 'GET', '/api/review')
    expect(productionReview.status).toBe(200)
    const pendingItems = (
      productionReview.json as { items: Array<{ key: string; decision: string }> }
    ).items
    expect(pendingItems).toEqual([])

    expect(loadDiscoveryRecords(registryDir)).toEqual([])
    expect(listScopePlans(registryDir)).toEqual([])
    expect(existsSync(join(registryDir, 'queue.json'))).toBe(false)
    expect(existsSync(join(registryDir, 'scope-plans.json'))).toBe(false)
    expect(existsSync(join(registryDir, 'proof-qualifications.json'))).toBe(false)
    expect(existsSync(join(registryDir, 'acceptance'))).toBe(false)
    expect(existsSync(join(registryDir, 'acceptance.validation'))).toBe(true)
    expect(existsSync(join(registryDir, 'scope-plans.validation.json'))).toBe(true)
    expect(existsSync(join(registryDir, 'queue.validation.json'))).toBe(true)
    expect(git(seam.target, 'rev-parse', 'HEAD')).toBe(targetHeadBefore)
    expect(git(seam.target, 'status', '--porcelain')).toBe(targetStatusBefore)

    const producerEvent = await call(server, cookie, 'GET', '/api/events?limit=100')
    const events = (producerEvent.json as { events: Array<Record<string, unknown>> }).events
    expect(
      events.some((event) => event.kind === 'porting.promoted' && event.validationOnly === true),
    ).toBe(true)

    const validationBlocked = await runInProcess(seam, [
      'scope',
      'amend',
      '--plan',
      validationRevision.planId,
      '--identity',
      'validator',
      '--identity-credential',
      validatorCredential,
      '--json',
    ])
    expect(validationBlocked.code).toBe(1)
    expect(validationBlocked.stderr).toContain('ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED')
    const productionQueueWrite = await call(
      server,
      cookie,
      'POST',
      `/api/queue/${absorbingId}/enqueue`,
      {},
      'validator',
      validatorCredential,
    )
    expect(productionQueueWrite.status).toBe(403)
    expect((productionQueueWrite.json as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED',
    )
    const productionConfirm = await runInProcess(seam, [
      'item',
      'confirm-done',
      absorbingId,
      '--proof-digest',
      absorbingFacts.proofDigest,
      '--identity',
      'owner',
      '--identity-credential',
      ownerCredential,
      '--json',
    ])
    expect(productionConfirm.code).toBe(1)
    expect(productionConfirm.stderr).toContain('ATLAS_ITEM_UNKNOWN')
    expect(suiteDirByName.size).toBe(2)
  })
})
