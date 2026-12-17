import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { qualifyProductProofWrite } from '../core/board/qualification.ts'
import {
  type AcceptanceCase,
  type AcceptanceSuiteManifest,
  type AcceptanceSuiteScope,
  acceptanceSuiteManifestSchema,
  type IndependentAcceptance,
  independentAcceptanceSchema,
  type PortItem,
  type ProofQualification,
  type ProofRecord,
} from '../shared/contracts.ts'
import { canonicalJson, type Json } from '../shared/json.ts'
import { sha256Hex } from '../shared/sha256.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const SHA = 'a'.repeat(64)
const SUITE_FILE_CONTENT = 'process.exit(0)\n'

export interface AcceptanceFixtureOptions {
  itemId?: string
  criteriaRevision?: number
  criteria?: string[]
  scope?: AcceptanceSuiteScope
  suiteId?: string
  suiteVersion?: number
  outcome?: 'passed' | 'failed'
  sourceEquivalence?: IndependentAcceptance['sourceEquivalence']
  inferredReference?: boolean
  claimObserved?: boolean
  target?: Partial<IndependentAcceptance['target']>
  breakManifestDigest?: boolean
  suiteFileContent?: string
}

/**
 * A schema-valid independent acceptance evidence record for rule-table and
 * read-surface tests. It is a fixture object only; no test writes it through
 * a production approval path as a manufactured approval.
 */
export function acceptanceEvidenceFixture(
  options: AcceptanceFixtureOptions = {},
): IndependentAcceptance {
  const itemId = options.itemId ?? 'F-001'
  const criteriaRevision = options.criteriaRevision ?? 1
  const criteria = options.criteria ?? ['zoom-follows-pointer']
  const scope = options.scope ?? {
    items: [{ itemId, criteriaRevision }],
  }
  const cases: AcceptanceCase[] = criteria.map((criterionId) => ({
    id: `case-${criterionId}`,
    kind: 'boundary',
    criterionRefs: [{ itemId, criterionId }],
    command: ['node', 'case.cjs'],
    expectedExitCode: 0,
    ...(options.inferredReference === true
      ? {
          reference: {
            output: '42',
            provenance: 'inferred-from-specification' as const,
            deterministic: true as const,
            ...(options.claimObserved === true
              ? { equivalenceClaim: 'independently-observed-from-source' as const }
              : {}),
          },
        }
      : {}),
  }))
  const authoredBy = {
    identityId: 'verifier-1',
    identityKind: 'verifier' as const,
    at: ISO,
    decision: 'acceptance suite authored',
  }
  const suiteFileContent = options.suiteFileContent ?? SUITE_FILE_CONTENT
  const suiteFileHash = sha256Hex(suiteFileContent)
  const manifestCandidate: AcceptanceSuiteManifest = {
    schemaVersion: 1,
    suiteId: options.suiteId ?? 'SUITE-1',
    version: options.suiteVersion ?? 1,
    title: 'Acceptance suite fixture',
    scope,
    cases,
    files: [{ path: 'case.cjs', sha256: suiteFileHash }],
    authoredBy,
    createdAt: ISO,
  }
  const manifest = acceptanceSuiteManifestSchema.parse(manifestCandidate)
  const manifestDigest = sha256Hex(canonicalJson(manifest as unknown as Json))
  const outcome = options.outcome ?? 'passed'
  const resultCases = cases.map((entry) => ({
    caseId: entry.id,
    kind: entry.kind,
    criterionRefs: entry.criterionRefs,
    command: entry.command,
    expandedCommand: entry.command,
    expectedExitCode: 0,
    exitCode: outcome === 'failed' ? 1 : 0,
    outcome: outcome === 'failed' ? ('failed' as const) : ('passed' as const),
    failReasons: outcome === 'failed' ? ['case failed'] : [],
    outputDigest: SHA,
    outputMatchedReference: entry.reference === undefined ? null : outcome === 'passed',
    ...(entry.reference === undefined ? {} : { reference: entry.reference }),
    startedAt: ISO,
    endedAt: ISO,
    durationMs: 1,
    logPath: `.atlas/acceptance/verify-fixture/${entry.id}.log`,
    logDigest: SHA,
  }))
  const coverage = scope.items.flatMap((scopeItem) =>
    criteria
      .filter(() => scopeItem.itemId === itemId)
      .map((criterionId) => ({
        itemId: scopeItem.itemId,
        criterionId,
        criteriaRevision: scopeItem.criteriaRevision,
        caseIds: [`case-${criterionId}`],
        covered: true,
      })),
  )
  const referenceProvenance = cases.flatMap((entry) =>
    entry.reference === undefined
      ? []
      : [
          {
            origin: 'case' as const,
            id: entry.id,
            provenance: entry.reference.provenance,
            ...(entry.reference.equivalenceClaim === undefined
              ? {}
              : { equivalenceClaim: entry.reference.equivalenceClaim }),
          },
        ],
  )
  const sourceEquivalence =
    options.sourceEquivalence ??
    (referenceProvenance.some((entry) => entry.provenance === 'inferred-from-specification')
      ? 'inferred-from-specification'
      : referenceProvenance.length > 0
        ? 'observed-from-source'
        : 'not-claimed')
  const sourceEvidence = [
    {
      pointer: 'agent-desk:File/src/app.py',
      path: 'src/app.py',
      sha256: 'c'.repeat(64),
    },
  ]
  const sourceEvidenceDigest = sha256Hex(canonicalJson(sourceEvidence as unknown as Json))
  const validationConfig: IndependentAcceptance['validationConfig']['config'] = {
    sources: { include: ['src/**/*.ts'], exclude: [] },
    validationCommands: [{ id: 'validate', argv: ['node', 'validate.cjs'] }],
    generatedArtifacts: [],
    tests: { command: ['node', 'test.cjs'], checkKind: 'unit' },
  }
  const validationConfigDigest = sha256Hex(canonicalJson(validationConfig as unknown as Json))
  const evidence: IndependentAcceptance = {
    contractVersion: 1,
    evidenceId: 'verify-fixture',
    verifier: {
      identityId: 'verifier-1',
      identityKind: 'verifier',
      gateRecord: {
        identityId: 'verifier-1',
        identityKind: 'verifier',
        at: ISO,
        criteriaRevision,
        evidenceRevision: 'spec:1:suite:SUITE-1@v1',
        decision: 'independent acceptance passed',
        workspaceClassification: 'production',
      },
    },
    provenance: {
      tool: 'atlas',
      task: 'verify',
      verifyRunId: 'verify-fixture',
      recordedAt: ISO,
    },
    scope,
    criteriaRevision,
    specification: {
      revision: 1,
      criteriaRevision,
      specDigest: 'b'.repeat(64),
      sourceEvidenceDigest,
      referenceProvenance: { inferredFromSpecification: 0, observedFromSource: 0 },
      frozenAt: ISO,
      frozenBy: {
        identityId: 'verifier-1',
        identityKind: 'verifier',
        at: ISO,
        decision: 'behavioural specification frozen',
        workspaceClassification: 'production',
      },
      approvedBy: 'owner',
      approvedAt: ISO,
      approvalGateRecord: {
        identityId: 'owner',
        identityKind: 'owner',
        at: ISO,
        criteriaRevision,
        evidenceRevision: `spec:1:criteria:${criteriaRevision}`,
        decision: 'behavioural specification approved',
        workspaceClassification: 'production',
      },
    },
    sourceEvidence,
    sourceEvidenceDigest,
    suite: {
      suiteId: manifest.suiteId,
      version: manifest.version,
      manifestDigest: options.breakManifestDigest === true ? 'd'.repeat(64) : manifestDigest,
      manifest,
    },
    target: {
      portingRunId: 'run-20261213T000000Z-fixture',
      branch: 'port/F-001-run-20261213T000000Z-fixture',
      baseCommit: 'base-commit',
      headCommit: 'head-commit',
      treeHash: 'e'.repeat(64),
      ...options.target,
    },
    validationConfig: {
      digest: validationConfigDigest,
      config: validationConfig,
    },
    results: {
      outcome,
      cases: resultCases,
      failureReasons: outcome === 'failed' ? ['case failed'] : [],
      startedAt: ISO,
      endedAt: ISO,
    },
    criterionCoverage: coverage,
    referenceProvenance,
    sourceEquivalence,
  }
  // The schema refuses an inferred reference claiming observed equivalence,
  // so callers constructing that broken shape receive the parsed refusal.
  return independentAcceptanceSchema.parse(evidence)
}

/** Minimal authoritative validation binding paired with the fixture target. */
export function authoritativeValidationFixture(
  target: Partial<IndependentAcceptance['target']> = {},
  configDigest?: string,
): import('../shared/contracts.ts').AuthoritativeValidation {
  const evidence = acceptanceEvidenceFixture({ target })
  const digest = configDigest ?? evidence.validationConfig.digest
  return {
    contractVersion: 1,
    implementationRevision: {
      portingRunId: evidence.target.portingRunId,
      branch: evidence.target.branch,
      baseCommit: evidence.target.baseCommit,
      headCommit: evidence.target.headCommit,
      treeHash: evidence.target.treeHash,
      authoritativeSourceCount: 1,
      authoritativeSourceDigest: '1'.repeat(64),
    },
    configDigest: digest,
    config: evidence.validationConfig.config,
    validationResults: [
      {
        id: 'validate',
        argv: ['node', 'validate.cjs'],
        exitCode: 0,
        outcome: 'passed',
        startedAt: ISO,
        endedAt: ISO,
        durationMs: 1,
        logPath: '.atlas/runs/fixture/validation-validate.log',
        logDigest: SHA,
      },
    ],
    generatedArtifacts: [],
    tests: evidence.validationConfig.config.tests,
  }
}

/** Write the fixture suite version to disk so read/gate paths can verify it. */
export function writeAcceptanceSuiteFixture(
  registryDir: string,
  evidence: IndependentAcceptance,
): void {
  const versionDir = join(
    registryDir,
    'acceptance',
    'suites',
    evidence.suite.suiteId,
    `v${evidence.suite.version}`,
  )
  const filesDir = join(versionDir, 'files')
  mkdirSync(filesDir, { recursive: true })
  const manifest = evidence.suite.manifest
  for (const file of manifest.files) {
    const content = file.path === 'case.cjs' ? SUITE_FILE_CONTENT : ''
    writeFileSync(join(filesDir, ...file.path.split('/')), content, 'utf8')
  }
  writeFileSync(
    join(versionDir, 'suite.json'),
    `${canonicalJson(manifest as unknown as Json)}\n`,
    'utf8',
  )
  writeFileSync(
    join(versionDir, 'manifest.sha256'),
    `${sha256Hex(canonicalJson(manifest as unknown as Json))}\n`,
    'utf8',
  )
}

export function legacyProofQualification(): ProofQualification {
  return {
    schemaVersion: 3,
    writtenBy: 'migration',
    policy: 'legacy-trusted-migration',
    entryId: 'PQ-legacy-fixture',
  }
}

export function productProofQualification(): ProofQualification {
  return {
    schemaVersion: 3,
    writtenBy: 'atlas',
    policy: 'both-evidence-required',
    entryId: 'PQ-product-fixture',
  }
}

/** Attach product qualification plus both evidence gates to a proof fixture. */
export function verifiedProofFixture(
  registryDir: string,
  item: Pick<PortItem, 'id' | 'criteria'>,
  proof: ProofRecord,
  options: { criteriaRevision?: number | undefined; criteria?: string[] | undefined } = {},
): ProofRecord {
  const itemCriteria = item.criteria?.entries.map((entry) => entry.id) ?? []
  const criteria = options.criteria ?? (itemCriteria.length > 0 ? itemCriteria : ['criterion'])
  const evidence = acceptanceEvidenceFixture({
    itemId: item.id,
    criteriaRevision: options.criteriaRevision ?? item.criteria?.revision ?? 0,
    criteria,
  })
  writeAcceptanceSuiteFixture(registryDir, evidence)
  const { qualification: _unsealed, ...unsealed } = proof
  return qualifyProductProofWrite({
    registryDir,
    itemId: item.id,
    proof: {
      ...unsealed,
      authoritativeValidation: authoritativeValidationFixture(
        evidence.target,
        evidence.validationConfig.digest,
      ),
      independentAcceptance: evidence,
    },
    actor: 'verifier-1',
  })
}

/** Seal an arbitrary proof through the product write helper for read-surface fixtures. */
export function sealProductProofFixture(
  registryDir: string,
  itemId: string,
  proof: ProofRecord,
): ProofRecord {
  const { qualification: _unsealed, ...unsealed } = proof
  return qualifyProductProofWrite({
    registryDir,
    itemId,
    proof: unsealed,
    actor: 'fixture',
  })
}
