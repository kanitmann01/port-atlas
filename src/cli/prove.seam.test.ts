import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addIdentity, setWorkspaceClassification } from '../core/identity/store.ts'
import { JobStore } from '../core/jobs/store.ts'
import { assignQueuedItem, enqueueItem } from '../core/queue/store.ts'
import { requirePortItem, savePortItem } from '../core/registry/items.ts'
import { createSeam, git, parseJson, runInProcess, type Seam } from './seam.test-utils.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const seams: Seam[] = []

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

interface ProveSetup {
  seam: Seam
  passScript: string
  failScript: string
  emptyScript: string
  itemPath: string
  ownerCredential: string
  validatorCredential: string
}

/**
 * A workspace whose item has a successful porting outcome fixture: a real
 * git worktree of the target under the cache plus outcome.json, the same
 * shape `atlas run port` records. The ported file uses its only helper,
 * so leanness reports no single-use helper.
 */
async function setupProveSeam(
  holderAgentId = 'agent-1',
  options: { validationOutcome?: boolean } = {},
): Promise<ProveSetup> {
  const seam = createSeam()
  seams.push(seam)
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
  const ownerCredential = parseJson<{ ownerCredential?: string }>(init).ownerCredential ?? ''
  expect(ownerCredential).toBeTruthy()
  const registryDir = join(seam.workspace, 'registry')
  const validatorCredential = addIdentity({
    registryDir,
    credential: ownerCredential,
    id: 'validator',
    kind: 'validation',
  }).credential
  savePortItem(registryDir, {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Port hello',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/src/app.py'],
    links: [],
    tickets: [],
    criteria: {
      revision: 1,
      entries: [
        {
          id: 'hello-works',
          tier: 'tier2',
          currentBehaviour: 'hello greets by name',
          expectedBehaviour: 'hello greets by name',
          evidence: ['agent-desk:File/src/app.py'],
        },
      ],
      advisorNotes: [],
      approval: { revision: 1, by: 'owner', at: ISO },
    },
    proof: {
      behaviourChecks: [],
      tiers: [
        { tier: 'tier0', outcome: 'matched', sourcePointer: 's0', targetPointer: 'd0' },
        { tier: 'tier1', outcome: 'matched', sourcePointer: 's1', targetPointer: 'd1' },
        { tier: 'tier2', outcome: 'matched', sourcePointer: 's2', targetPointer: 'd2' },
        { tier: 'tier3', outcome: 'matched', sourcePointer: 's3', targetPointer: 'd3' },
      ],
      exceptions: [],
    },
  })
  enqueueItem({ registryDir, itemId: 'F-001' })
  assignQueuedItem({
    registryDir,
    itemId: 'F-001',
    agentId: holderAgentId,
    targetPath: seam.target,
    sourcePath: seam.source,
  })

  const cacheDir = join(seam.workspace, '.atlas')
  const portingRunId = 'run-20261213T000000Z-seam01'
  const worktreePath = join(cacheDir, 'port-worktrees', `F-001-${portingRunId}`)
  const baseCommit = git(seam.target, 'rev-parse', 'HEAD')
  git(seam.target, 'worktree', 'add', '-b', `port/F-001-${portingRunId}`, worktreePath, 'HEAD')
  writeFileSync(
    join(worktreePath, 'src', 'ported.ts'),
    "export function greet(name: string): string {\n  return 'hi ' + name\n}\nexport const greeting = greet('x') + greet('y')\n",
  )
  const runFolder = join(cacheDir, 'runs', portingRunId)
  mkdirSync(runFolder, { recursive: true })
  writeFileSync(
    join(runFolder, 'outcome.json'),
    `${JSON.stringify(
      {
        runId: portingRunId,
        itemId: 'F-001',
        agentId: holderAgentId,
        runnerName: 'claude',
        model: null,
        outcome: 'succeeded',
        worktreePath,
        branch: `port/F-001-${portingRunId}`,
        baseCommit,
        sourceCommit: null,
        agentCommitted: false,
        changedFiles: ['src/ported.ts'],
        diffStat: '',
        targetDirty: false,
        targetStatus: [],
        sourceFiles: [],
        transcriptPath: join(runFolder, 'transcript.jsonl'),
        runFolder,
        ...(options.validationOutcome === true ? { validationOnly: true } : {}),
      },
      null,
      2,
    )}\n`,
    'utf8',
  )

  const passScript = join(seam.root, 'pass.cjs')
  writeFileSync(
    passScript,
    "console.log('# pass 1');\nconsole.log('# fail 0');\nconsole.log('# skipped 0')\n",
  )
  const emptyScript = join(seam.root, 'empty.cjs')
  writeFileSync(emptyScript, '')
  const failScript = join(seam.root, 'fail.cjs')
  writeFileSync(failScript, "console.log('1 failed');\nprocess.exit(2)\n")
  const validationScript = join(seam.root, 'validate.cjs')
  writeFileSync(validationScript, "console.log('validate ok')\n")
  const configPath = join(seam.workspace, 'atlas.config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
  config.porting = {
    authoritativeImplementation: {
      sources: { include: ['src/**/*.ts'], exclude: ['src/**/*.test.ts'] },
      validationCommands: [{ id: 'validate', argv: [process.execPath, validationScript] }],
      generatedArtifacts: [],
      runtimeTwins: { patterns: ['**/*.js'] },
    },
  }
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
  return {
    seam,
    passScript,
    failScript,
    emptyScript,
    itemPath: join(registryDir, 'items', 'F-001.json'),
    ownerCredential,
    validatorCredential,
  }
}

describe('atlas run prove (seam)', () => {
  it('dry-run prints the proving plan and writes nothing', async () => {
    const { seam, passScript, itemPath } = await setupProveSeam()
    const itemBefore = readFileSync(itemPath, 'utf8')
    const eventsBefore = readFileSync(join(seam.workspace, 'registry', 'events.jsonl'), 'utf8')
    const result = await runInProcess(seam, [
      'run',
      'prove',
      '--item',
      'F-001',
      '--test-command',
      process.execPath,
      '--test-command',
      passScript,
      '--dry-run',
    ])
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('dry-run F-001')
    expect(result.stdout).toContain('agent-1')
    expect(result.stdout).toContain('port-worktrees')
    expect(result.stdout).toContain(passScript)
    expect(result.stdout).toContain('validation  1 command(s), config sha256:')
    expect(result.stdout).toContain('validate')
    expect(result.stdout).toContain('artifacts   0 declared generated artifact mapping(s)')
    expect(result.stdout).toContain('1 behaviour check(s)')
    expect(readFileSync(itemPath, 'utf8')).toBe(itemBefore)
    expect(readFileSync(join(seam.workspace, 'registry', 'events.jsonl'), 'utf8')).toBe(
      eventsBefore,
    )
    const jobs = new JobStore(join(seam.workspace, '.atlas', 'graph.db'))
    try {
      expect(jobs.list().filter((job) => job.type === 'prove')).toHaveLength(0)
    } finally {
      jobs.close()
    }
  })

  it('proves through repeated --test-command argv parts and records passed machine evidence', async () => {
    const { seam, passScript } = await setupProveSeam()
    const result = await runInProcess(seam, [
      'run',
      'prove',
      '--item',
      'F-001',
      '--test-command',
      process.execPath,
      '--test-command',
      passScript,
      '--json',
    ])
    expect(result.code, result.stderr).toBe(0)
    const parsed = parseJson<{
      outcome: string
      exitCode: number
      skipped: number
      testsExecuted: boolean
      checksCount: number
      logRelativePath: string
      validationConfigDigest: string
      validationResults: Array<{ id: string; argv: string[]; exitCode: number; outcome: string }>
      authoritativeValidation: {
        configDigest: string
        validationResults: unknown[]
        implementationRevision: { headCommit: string; treeHash: string }
      }
      leanness: {
        singleUseHelpers: string[]
        productionLoc: number
        testLoc: number
        normalized?: {
          finalTree: { authoredImplementation: { files: number; lines: number } }
          diffChurn: { total: { added: number; deleted: number } }
          snapshot: { baseCommit: string; headCommit: string; treeHash: string }
        }
      }
      card: { column: string; blockers: string[] }
    }>(result)
    expect(parsed.outcome).toBe('passed')
    expect(parsed.exitCode).toBe(0)
    expect(parsed.skipped).toBe(0)
    expect(parsed.testsExecuted).toBe(true)
    expect(parsed.checksCount).toBe(1)
    expect(parsed.validationConfigDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.validationResults).toHaveLength(1)
    expect(parsed.validationResults[0]).toMatchObject({
      id: 'validate',
      exitCode: 0,
      outcome: 'passed',
    })
    expect(parsed.authoritativeValidation.configDigest).toBe(parsed.validationConfigDigest)
    expect(parsed.authoritativeValidation.validationResults).toHaveLength(1)
    expect(parsed.authoritativeValidation.implementationRevision.treeHash).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.leanness).toMatchObject({
      singleUseHelpers: [],
      productionLoc: 4,
      testLoc: 0,
    })
    expect(parsed.leanness.normalized?.finalTree.authoredImplementation).toEqual({
      files: 1,
      lines: 4,
    })
    expect(parsed.leanness.normalized?.diffChurn.total).toEqual({ added: 4, deleted: 0 })
    expect(parsed.leanness.normalized?.snapshot.headCommit).toBe(
      parsed.authoritativeValidation.implementationRevision.headCommit,
    )
    expect(parsed.card.column).toBe('blocked')
    expect(parsed.card.blockers.join(' ')).toContain('independent acceptance evidence is missing')
    expect(existsSync(join(seam.workspace, parsed.logRelativePath))).toBe(true)
    expect(parsed.logRelativePath.startsWith('.atlas/runs/')).toBe(true)

    const item = requirePortItem(join(seam.workspace, 'registry'), 'F-001')
    expect(item.proof?.behaviourChecks[0]?.result).toBe('passed')
    expect(item.proof?.behaviourChecks[0]?.evidence).toContain('tests:executed(1)')
    expect(item.proof?.behaviourChecks[0]?.evidence).toContain('skipped:0')
    expect(item.proof?.behaviourChecks[0]?.evidence).toContain('sha256:')
    expect(item.proof?.behaviourChecks[0]?.evidence).toContain(
      `config:${parsed.validationConfigDigest}`,
    )
    expect(item.proof?.tiers).toHaveLength(4)
    expect(item.proof?.authoritativeValidation?.validationResults[0]?.id).toBe('validate')
  })

  it('prints normalized leanness categories in text output', async () => {
    const { seam, passScript } = await setupProveSeam()
    const result = await runInProcess(seam, [
      'run',
      'prove',
      '--item',
      'F-001',
      '--test-command',
      process.execPath,
      '--test-command',
      passScript,
    ])
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain(
      'normalized  authored 1 file(s)/4 line(s); generated 0 file(s)/0 line(s) (excluded from authored)',
    )
    expect(result.stdout).toContain('churn       total +4/-0')
    expect(result.stdout).toContain('overhead    0 duplicate implementation(s), 0 line(s)')
    expect(result.stdout).toContain('compat      required public API 0, unnecessary 0')
  })

  it('uses the contract tests.command when no --test-command flag is given', async () => {
    const { seam, passScript } = await setupProveSeam()
    const configPath = join(seam.workspace, 'atlas.config.json')
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
      porting: { authoritativeImplementation: Record<string, unknown> }
    }
    config.porting.authoritativeImplementation.tests = {
      command: [process.execPath, passScript],
      timeoutMs: 60000,
    }
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
    const result = await runInProcess(seam, ['run', 'prove', '--item', 'F-001', '--json'])
    expect(result.code, result.stderr).toBe(0)
    const parsed = parseJson<{
      outcome: string
      authoritativeValidation: { tests: { command: string[]; timeoutMs: number } }
    }>(result)
    expect(parsed.outcome).toBe('passed')
    expect(parsed.authoritativeValidation.tests).toEqual({
      command: [process.execPath, passScript],
      checkKind: 'unit',
      timeoutMs: 60000,
    })
  })

  it('refuses coded with a migration fix when the workspace has no authoritative contract', async () => {
    const { seam, passScript, itemPath } = await setupProveSeam()
    const configPath = join(seam.workspace, 'atlas.config.json')
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
    config.porting = { testCommand: [process.execPath, passScript] }
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
    const before = readFileSync(itemPath, 'utf8')
    const result = await runInProcess(seam, ['run', 'prove', '--item', 'F-001'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_PROVING_VALIDATION_CONFIG_MISSING')
    expect(result.stderr).toContain('authoritativeImplementation')
    expect(readFileSync(itemPath, 'utf8')).toBe(before)
  })

  it('falls back to porting.testCommand from the workspace config', async () => {
    const { seam, passScript } = await setupProveSeam()
    const configPath = join(seam.workspace, 'atlas.config.json')
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
    config.porting = {
      ...(config.porting as Record<string, unknown>),
      testCommand: [process.execPath, passScript],
      checkKind: 'integration',
    }
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)

    const result = await runInProcess(seam, ['run', 'prove', '--item', 'F-001'])
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('outcome     passed')
    expect(result.stdout).toContain('tests       executed (1 parsed from output)')
    const item = requirePortItem(join(seam.workspace, 'registry'), 'F-001')
    expect(item.proof?.behaviourChecks[0]?.kind).toBe('integration')
  })

  it('refuses with no flag and no config command, writing no proof', async () => {
    const { seam, itemPath } = await setupProveSeam()
    const before = readFileSync(itemPath, 'utf8')
    const result = await runInProcess(seam, ['run', 'prove', '--item', 'F-001'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_PROVING_NO_TEST_COMMAND')
    expect(readFileSync(itemPath, 'utf8')).toBe(before)
  })

  it('refuses a non-holder agent by name, writing no proof', async () => {
    const { seam, passScript, itemPath } = await setupProveSeam()
    const before = readFileSync(itemPath, 'utf8')
    const result = await runInProcess(seam, [
      'run',
      'prove',
      '--item',
      'F-001',
      '--agent',
      'someone-else',
      '--test-command',
      process.execPath,
      '--test-command',
      passScript,
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_PORTING_NOT_HOLDER')
    expect(readFileSync(itemPath, 'utf8')).toBe(before)
  })

  it('returns failed checks and exit 1 when the test command fails', async () => {
    const { seam, failScript } = await setupProveSeam()
    const result = await runInProcess(seam, [
      'run',
      'prove',
      '--item',
      'F-001',
      '--test-command',
      process.execPath,
      '--test-command',
      failScript,
    ])
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('outcome     failed (test exit 2)')
    const item = requirePortItem(join(seam.workspace, 'registry'), 'F-001')
    expect(item.proof?.behaviourChecks[0]?.result).toBe('failed')
    expect(item.proof?.behaviourChecks[0]?.evidence).toContain('exit 2')
  })

  it('rejects a missing item and a bad check kind as usage errors', async () => {
    const { seam, passScript } = await setupProveSeam()
    const missing = await runInProcess(seam, ['run', 'prove'])
    expect(missing.code).toBe(2)
    const badKind = await runInProcess(seam, [
      'run',
      'prove',
      '--item',
      'F-001',
      '--check-kind',
      'eyeball',
      '--test-command',
      process.execPath,
      '--test-command',
      passScript,
    ])
    expect(badKind.code).toBe(2)
  })
  it('blocks a vacuous exit-0 run through the CLI: failed checks, exit 1', async () => {
    const { seam, emptyScript } = await setupProveSeam()
    const result = await runInProcess(seam, [
      'run',
      'prove',
      '--item',
      'F-001',
      '--test-command',
      process.execPath,
      '--test-command',
      emptyScript,
    ])
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('outcome     failed (test exit 0)')
    expect(result.stdout).toContain('tests       unknown')
    const item = requirePortItem(join(seam.workspace, 'registry'), 'F-001')
    expect(item.proof?.behaviourChecks[0]?.result).toBe('failed')
    expect(item.proof?.behaviourChecks[0]?.evidence).toContain('FAILED:')
    expect(item.proof?.behaviourChecks[0]?.evidence).toContain('tests:unknown')
  })

  it('accepts the --test-command=<part> equals form for dash-led argv parts', async () => {
    const { seam, passScript } = await setupProveSeam()
    const result = await runInProcess(seam, [
      'run',
      'prove',
      '--item',
      'F-001',
      `--test-command=${process.execPath}`,
      `--test-command=${passScript}`,
      '--test-command=--run',
      '--json',
    ])
    expect(result.code, result.stderr).toBe(0)
    const parsed = parseJson<{ outcome: string; testCommand: string[] }>(result)
    expect(parsed.outcome).toBe('passed')
    expect(parsed.testCommand).toEqual([process.execPath, passScript, '--run'])
  })

  it('requires the holder credential and refuses a validation holder in production', async () => {
    const { seam, passScript, ownerCredential, validatorCredential } = await setupProveSeam(
      'validator',
      { validationOutcome: true },
    )
    const argsBase = [
      'run',
      'prove',
      '--item',
      'F-001',
      '--test-command',
      process.execPath,
      '--test-command',
      passScript,
    ]
    const production = await runInProcess(seam, argsBase)
    expect(production.code).toBe(1)
    expect(production.stderr).toContain('ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED')
    setWorkspaceClassification(join(seam.workspace, 'registry'), 'validation', ownerCredential)
    const noCredential = await runInProcess(seam, argsBase)
    expect(noCredential.code).toBe(1)
    expect(noCredential.stderr).toContain('ATLAS_IDENTITY_CREDENTIAL_REQUIRED')
    const registryDir = join(seam.workspace, 'registry')
    const existing = requirePortItem(registryDir, 'F-001') as never as Record<string, unknown>
    const withoutProof = { ...existing }
    delete withoutProof.proof
    savePortItem(registryDir, withoutProof as never)
    const simulated = await runInProcess(seam, [
      ...argsBase,
      '--identity-credential',
      validatorCredential,
    ])
    expect(simulated.code, simulated.stderr).toBe(0)
    const item = requirePortItem(registryDir, 'F-001')
    expect(item.proof?.validationOnly).toBe(true)
  })

  it('proves from a validation overlay assignment and keeps production prove ignoring it', async () => {
    const { seam, passScript, ownerCredential, validatorCredential } = await setupProveSeam(
      'validator',
      { validationOutcome: true },
    )
    const registryDir = join(seam.workspace, 'registry')
    const queueFile = join(registryDir, 'queue.json')
    rmSync(queueFile)
    const existing = requirePortItem(registryDir, 'F-001') as never as Record<string, unknown>
    const productionProofBefore = structuredClone(existing.proof)
    setWorkspaceClassification(registryDir, 'validation', ownerCredential)
    const withoutProof = { ...existing }
    delete withoutProof.proof
    savePortItem(registryDir, withoutProof as never)
    enqueueItem({ registryDir, itemId: 'F-001', identity: 'validator' })
    assignQueuedItem({
      registryDir,
      itemId: 'F-001',
      identity: 'validator',
      agentId: 'validator',
      sourcePath: seam.source,
      targetPath: seam.target,
    })
    expect(existsSync(queueFile)).toBe(false)
    const args = [
      'run',
      'prove',
      '--item',
      'F-001',
      '--test-command',
      process.execPath,
      '--test-command',
      passScript,
    ]
    const simulated = await runInProcess(seam, [
      ...args,
      '--identity-credential',
      validatorCredential,
    ])
    expect(simulated.code, simulated.stderr).toBe(0)
    expect(requirePortItem(registryDir, 'F-001').proof?.validationOnly).toBe(true)
    expect(existsSync(queueFile)).toBe(false)
    const runsDir = join(seam.workspace, '.atlas', 'runs')
    const runsAfterSimulated = readdirSync(runsDir).sort()
    const productionIdentity = await runInProcess(seam, [
      ...args,
      '--identity-credential',
      ownerCredential,
    ])
    expect(productionIdentity.code).toBe(1)
    expect(productionIdentity.stderr).toContain('ATLAS_QUEUE_NOT_ASSIGNED')
    expect(requirePortItem(registryDir, 'F-001').proof?.validationOnly).toBe(true)
    expect(readdirSync(runsDir).sort()).toEqual(runsAfterSimulated)
    setWorkspaceClassification(registryDir, 'production', ownerCredential)
    const afterReclassify = await runInProcess(seam, [
      ...args,
      '--identity-credential',
      validatorCredential,
    ])
    expect(afterReclassify.code).toBe(1)
    expect(afterReclassify.stderr).toContain('ATLAS_QUEUE_NOT_ASSIGNED')
    expect(requirePortItem(registryDir, 'F-001').proof).toEqual(productionProofBefore)
    expect(requirePortItem(registryDir, 'F-001').proof?.validationOnly).toBeUndefined()
    expect(existsSync(join(registryDir, 'items.validation', 'F-001.json'))).toBe(true)
    expect(readdirSync(runsDir).sort()).toEqual(runsAfterSimulated)
    expect(existsSync(queueFile)).toBe(false)
  })

  it('proves a validation overlay assignment held by a configured agent identity', async () => {
    const { seam, passScript, ownerCredential } = await setupProveSeam('agent-1', {
      validationOutcome: true,
    })
    const registryDir = join(seam.workspace, 'registry')
    const queueFile = join(registryDir, 'queue.json')
    rmSync(queueFile)
    setWorkspaceClassification(registryDir, 'validation', ownerCredential)
    const agent = addIdentity({
      registryDir,
      credential: ownerCredential,
      id: 'agent-1',
      kind: 'agent',
    })
    const existing = requirePortItem(registryDir, 'F-001') as never as Record<string, unknown>
    const withoutProof = { ...existing }
    delete withoutProof.proof
    savePortItem(registryDir, withoutProof as never)
    enqueueItem({ registryDir, itemId: 'F-001', identity: 'validator' })
    assignQueuedItem({
      registryDir,
      itemId: 'F-001',
      identity: 'validator',
      agentId: 'agent-1',
      sourcePath: seam.source,
      targetPath: seam.target,
    })
    expect(existsSync(queueFile)).toBe(false)
    const proved = await runInProcess(seam, [
      'run',
      'prove',
      '--item',
      'F-001',
      '--test-command',
      process.execPath,
      '--test-command',
      passScript,
      '--identity-credential',
      agent.credential,
    ])
    expect(proved.code, proved.stderr).toBe(0)
    expect(requirePortItem(registryDir, 'F-001').proof?.validationOnly).toBe(true)
    expect(existsSync(queueFile)).toBe(false)
  })

  it('refuses an uncredentialed prove against a validation overlay held by an unconfigured identity before any test runs', async () => {
    const { seam, ownerCredential } = await setupProveSeam('validator', { validationOutcome: true })
    const registryDir = join(seam.workspace, 'registry')
    const queueFile = join(registryDir, 'queue.json')
    const overlayFile = join(registryDir, 'queue.validation.json')
    rmSync(queueFile)
    const existing = requirePortItem(registryDir, 'F-001') as never as Record<string, unknown>
    const withoutProof = { ...existing }
    delete withoutProof.proof
    savePortItem(registryDir, withoutProof as never)
    setWorkspaceClassification(registryDir, 'validation', ownerCredential)
    enqueueItem({ registryDir, itemId: 'F-001', identity: 'validator' })
    assignQueuedItem({
      registryDir,
      itemId: 'F-001',
      identity: 'validator',
      agentId: 'agent-c',
      sourcePath: seam.source,
      targetPath: seam.target,
    })
    expect(existsSync(queueFile)).toBe(false)
    const markerPath = join(seam.root, 'test-ran.marker')
    const markerScript = join(seam.root, 'marker.cjs')
    writeFileSync(
      markerScript,
      `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran')
console.log('# pass 1')
console.log('# fail 0')
console.log('# skipped 0')
`,
    )
    const runsDir = join(seam.workspace, '.atlas', 'runs')
    const runsBefore = readdirSync(runsDir).sort()
    const eventsBefore = readFileSync(join(registryDir, 'events.jsonl'), 'utf8')
    const overlayBefore = readFileSync(overlayFile, 'utf8')
    const result = await runInProcess(seam, [
      'run',
      'prove',
      '--item',
      'F-001',
      '--test-command',
      process.execPath,
      '--test-command',
      markerScript,
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_PROVING_VALIDATION_HOLDER_REQUIRED')
    expect(result.stderr).toContain('agent-c')
    expect(result.stderr).toContain('no test ran')
    expect(existsSync(markerPath)).toBe(false)
    expect(readdirSync(runsDir).sort()).toEqual(runsBefore)
    expect(readFileSync(join(registryDir, 'events.jsonl'), 'utf8')).toBe(eventsBefore)
    expect(readFileSync(overlayFile, 'utf8')).toBe(overlayBefore)
    expect(existsSync(queueFile)).toBe(false)
    expect(requirePortItem(registryDir, 'F-001').proof).toBeUndefined()
    const jobs = new JobStore(join(seam.workspace, '.atlas', 'graph.db'))
    try {
      expect(jobs.list().filter((job) => job.type === 'prove')).toHaveLength(0)
    } finally {
      jobs.close()
    }
  })

  it('refuses the space form for a dash-led argv part as a usage error', async () => {
    const { seam } = await setupProveSeam()
    const result = await runInProcess(seam, [
      'run',
      'prove',
      '--item',
      'F-001',
      '--test-command',
      '--run',
    ])
    expect(result.code).toBe(2)
  })

  it('refuses an empty --test-command part as a usage error, not a coded refusal', async () => {
    const { seam } = await setupProveSeam()
    const result = await runInProcess(seam, ['run', 'prove', '--item', 'F-001', '--test-command='])
    expect(result.code).toBe(2)
    expect(result.stderr).not.toContain('ATLAS_PROVING_NO_TEST_COMMAND')
  })
})
