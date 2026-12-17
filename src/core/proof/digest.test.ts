import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type {
  AuthoritativeValidation,
  BehaviourCheck,
  Leanness,
  ProofException,
  ProofRecord,
  TierConformance,
} from '../../shared/contracts.ts'
import { normalizedLeannessFixture } from '../../testing/leanness-fixture.ts'
import { canonicalProofJson, proofDigest } from './digest.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const CHECK: BehaviourCheck = {
  kind: 'unit',
  name: 'zoom works',
  result: 'passed',
  evidence: 'pr-260 test output',
}
const TIER: TierConformance = {
  tier: 'tier0',
  outcome: 'matched',
  sourcePointer: 'src0',
  targetPointer: 'dst0',
}
const EXCEPTION: ProofException = {
  tier: 'tier2',
  sourceBehaviour: 'old wording',
  targetDifference: 'new wording',
  reason: 'localise',
}
const LEANNESS: Leanness = { singleUseHelpers: ['zoom-helper'], productionLoc: 10, testLoc: 5 }
const HASH = 'a'.repeat(64)

function binding(): AuthoritativeValidation {
  return {
    contractVersion: 1,
    implementationRevision: {
      portingRunId: 'run-port-1',
      branch: 'port/F-001-run-port-1',
      baseCommit: 'base1',
      headCommit: 'head1',
      treeHash: HASH,
      authoritativeSourceCount: 1,
      authoritativeSourceDigest: HASH,
    },
    configDigest: HASH,
    config: {
      sources: { include: ['src/**/*.ts'], exclude: [] },
      validationCommands: [{ id: 'check', argv: ['node', 'check.cjs'] }],
      generatedArtifacts: [],
      tests: { command: ['node', 'test.cjs'], checkKind: 'unit' },
    },
    validationResults: [
      {
        id: 'check',
        argv: ['node', 'check.cjs'],
        exitCode: 0,
        outcome: 'passed',
        startedAt: ISO,
        endedAt: ISO,
        durationMs: 1,
        logPath: '.atlas/runs/run-prove-1/validation-check.log',
        logDigest: HASH,
      },
    ],
    generatedArtifacts: [],
    tests: { command: ['node', 'test.cjs'], checkKind: 'unit' },
  }
}

function baseProof(): ProofRecord {
  return {
    behaviourChecks: [{ ...CHECK }],
    tiers: [{ ...TIER }],
    exceptions: [{ ...EXCEPTION }],
    leanness: { ...LEANNESS, singleUseHelpers: [...LEANNESS.singleUseHelpers] },
  }
}

describe('the proof digest (canonical JSON, sorted keys, owner approvals excluded)', () => {
  it('hashes the canonical JSON with sorted keys and no owner approval fields', () => {
    const proof: ProofRecord = {
      ...baseProof(),
      exceptions: [{ ...EXCEPTION, approver: 'Dana' }],
      leanness: { ...LEANNESS, breachApprover: 'Dana' },
      ownerConfirmation: { by: 'Dana', at: ISO },
    }
    const canonical =
      '{"behaviourChecks":[{"evidence":"pr-260 test output","kind":"unit","name":"zoom works","result":"passed"}],"exceptions":[{"reason":"localise","sourceBehaviour":"old wording","targetDifference":"new wording","tier":"tier2"}],"leanness":{"productionLoc":10,"singleUseHelpers":["zoom-helper"],"testLoc":5},"tiers":[{"outcome":"matched","sourcePointer":"src0","targetPointer":"dst0","tier":"tier0"}]}'
    expect(canonicalProofJson(proof)).toBe(canonical)
    const expected = createHash('sha256').update(canonical, 'utf8').digest('hex')
    expect(proofDigest(proof)).toBe(expected)
    expect(proofDigest(proof)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is stable regardless of object key order in the stored record', () => {
    const shuffled = {
      tiers: [{ targetPointer: 'dst0', sourcePointer: 'src0', outcome: 'matched', tier: 'tier0' }],
      leanness: { testLoc: 5, productionLoc: 10, singleUseHelpers: ['zoom-helper'] },
      exceptions: [
        {
          reason: 'localise',
          targetDifference: 'new wording',
          tier: 'tier2',
          sourceBehaviour: 'old wording',
        },
      ],
      behaviourChecks: [
        { evidence: 'pr-260 test output', result: 'passed', name: 'zoom works', kind: 'unit' },
      ],
    } as unknown as ProofRecord
    expect(proofDigest(shuffled)).toBe(proofDigest(baseProof()))
  })

  it('does not change when only owner approval fields change', () => {
    const base = proofDigest(baseProof())
    const approved: ProofRecord = {
      ...baseProof(),
      exceptions: [{ ...EXCEPTION, approver: 'Dana' }],
      leanness: { ...LEANNESS, breachApprover: 'Dana' },
      ownerConfirmation: { by: 'Dana', at: ISO },
    }
    const approvedElsewhere: ProofRecord = {
      ...approved,
      exceptions: [{ ...EXCEPTION, approver: 'Sam' }],
      leanness: { ...LEANNESS, breachApprover: 'Sam' },
      ownerConfirmation: { by: 'Sam', at: '2026-12-14T00:00:00.000Z' },
    }
    expect(proofDigest(approved)).toBe(base)
    expect(proofDigest(approvedElsewhere)).toBe(base)
  })

  it('changes when any included proof field changes', () => {
    const base = proofDigest(baseProof())
    const variants: ProofRecord[] = [
      { ...baseProof(), behaviourChecks: [{ ...CHECK, result: 'failed' }] },
      { ...baseProof(), behaviourChecks: [{ ...CHECK, evidence: 'other evidence' }] },
      { ...baseProof(), tiers: [{ ...TIER, outcome: 'excepted' }] },
      { ...baseProof(), exceptions: [{ ...EXCEPTION, reason: 'different reason' }] },
      { ...baseProof(), leanness: { ...LEANNESS, productionLoc: 11 } },
      { ...baseProof(), leanness: { ...LEANNESS, singleUseHelpers: [] } },
    ]
    for (const variant of variants) {
      expect(proofDigest(variant)).not.toBe(base)
    }
  })

  it('keeps array order significant', () => {
    const twoChecks: ProofRecord = {
      ...baseProof(),
      behaviourChecks: [
        { kind: 'unit', name: 'a check', result: 'passed', evidence: 'e1' },
        { kind: 'unit', name: 'b check', result: 'passed', evidence: 'e2' },
      ],
    }
    const swapped: ProofRecord = {
      ...twoChecks,
      behaviourChecks: [...twoChecks.behaviourChecks].reverse(),
    }
    expect(proofDigest(twoChecks)).not.toBe(proofDigest(swapped))
  })

  it('binds authoritative validation evidence through the record and keeps approvals excluded', () => {
    const historical = baseProof()
    const bound: ProofRecord = { ...baseProof(), authoritativeValidation: binding() }
    expect(proofDigest(bound)).not.toBe(proofDigest(historical))
    const changedConfig: ProofRecord = {
      ...bound,
      authoritativeValidation: { ...binding(), configDigest: 'b'.repeat(64) },
    }
    expect(proofDigest(changedConfig)).not.toBe(proofDigest(bound))
    const changedResult: ProofRecord = {
      ...bound,
      authoritativeValidation: {
        ...binding(),
        validationResults: binding().validationResults.map((result) => ({
          ...result,
          logDigest: 'c'.repeat(64),
        })),
      },
    }
    expect(proofDigest(changedResult)).not.toBe(proofDigest(bound))
    const approved: ProofRecord = {
      ...bound,
      exceptions: [{ ...EXCEPTION, approver: 'Dana' }],
      leanness: { ...LEANNESS, breachApprover: 'Dana' },
      ownerConfirmation: { by: 'Dana', at: ISO },
    }
    expect(proofDigest(approved)).toBe(proofDigest(bound))
  })

  it('binds normalized leanness through the proof record and keeps breach approval excluded', () => {
    const base = proofDigest(baseProof())
    const normalized: ProofRecord = {
      ...baseProof(),
      leanness: { ...LEANNESS, normalized: normalizedLeannessFixture() },
    }
    expect(proofDigest(normalized)).not.toBe(base)
    const approved: ProofRecord = {
      ...normalized,
      leanness: {
        ...LEANNESS,
        normalized: normalizedLeannessFixture(),
        breachApprover: 'Dana',
      },
    }
    expect(proofDigest(approved)).toBe(proofDigest(normalized))
    const changed: ProofRecord = {
      ...normalized,
      leanness: {
        ...LEANNESS,
        normalized: {
          ...normalizedLeannessFixture(),
          finalTree: {
            ...normalizedLeannessFixture().finalTree,
            authoredImplementation: { files: 3, lines: 11 },
          },
        },
      },
    }
    expect(proofDigest(changed)).not.toBe(proofDigest(normalized))
  })

  it('keeps a historical proof record without the validation binding at its original digest', () => {
    const historical: ProofRecord = baseProof()
    expect(historical.authoritativeValidation).toBeUndefined()
    const canonical = canonicalProofJson(historical)
    expect(canonical).not.toContain('authoritativeValidation')
    expect(proofDigest(historical)).toBe(
      createHash('sha256').update(canonical, 'utf8').digest('hex'),
    )
  })
})
