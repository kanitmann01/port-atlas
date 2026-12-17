import { describe, expect, it } from 'vitest'
import type { PortItem, ProofRecord } from '../../shared/contracts.ts'
import {
  acceptanceEvidenceFixture,
  authoritativeValidationFixture,
  legacyProofQualification,
  productProofQualification,
} from '../../testing/acceptance-fixture.ts'
import { deriveBoardState } from '../board/derive.ts'
import { criteriaGate } from '../criteria/gate.ts'
import { deriveStatus, proofBlockers } from '../status/engine.ts'

const ISO = '2026-12-13T00:00:00.000Z'

function item(overrides: Partial<PortItem> = {}): PortItem {
  return {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Greeting',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/src/app.py'],
    links: [],
    tickets: [],
    criteria: {
      revision: 1,
      entries: [
        {
          id: 'zoom-follows-pointer',
          tier: 'tier2',
          currentBehaviour: 'zoom centres on pointer',
          expectedBehaviour: 'zoom centres on pointer',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
      advisorNotes: [],
      approval: { revision: 1, by: 'owner', at: ISO },
    },
    ...overrides,
  }
}

function baseProof(overrides: Partial<ProofRecord> = {}): ProofRecord {
  const target = {
    portingRunId: 'run-20261213T000000Z-fixture',
    branch: 'port/F-001-run-20261213T000000Z-fixture',
    baseCommit: 'base-commit',
    headCommit: 'head-commit',
    treeHash: 'e'.repeat(64),
  }
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-1 test output' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 4, testLoc: 0 },
    qualification: productProofQualification(),
    authoritativeValidation: authoritativeValidationFixture(target),
    independentAcceptance: acceptanceEvidenceFixture({ target }),
    ownerConfirmation: { by: 'owner', at: ISO },
    ...overrides,
  }
}

function failing(blockers: string[], needle: string): boolean {
  return blockers.some((blocker) => blocker.includes(needle))
}

describe('independent acceptance rule table (D46)', () => {
  it('requires both implementation and independent acceptance evidence for new proofs, while historical proofs stay readable', () => {
    expect(proofBlockers(baseProof(), item())).toEqual([])
    const missing = baseProof({ independentAcceptance: undefined })
    expect(proofBlockers(missing, item())).toContain('independent acceptance evidence is missing')
    expect(deriveStatus(item({ proof: missing }), []).status).toBe('inreview')
    expect(deriveStatus(item({ proof: missing }), []).reason).toContain(
      'independent acceptance evidence is missing',
    )
    expect(deriveBoardState(item({ proof: missing }), undefined).column).toBe('blocked')

    const historical = baseProof({
      authoritativeValidation: undefined,
      independentAcceptance: undefined,
    })
    expect(proofBlockers(historical, item())).toContain(
      'implementation validation binding is missing',
    )
    expect(proofBlockers(historical, item())).toContain(
      'independent acceptance evidence is missing',
    )
    expect(deriveStatus(item({ proof: historical }), []).status).toBe('inreview')
    expect(deriveBoardState(item({ proof: historical }), undefined).column).toBe('blocked')
    const unmarked = baseProof({ qualification: undefined })
    expect(proofBlockers(unmarked, item()).join(' ')).toContain(
      'proof record has no product-written qualification',
    )
    const trustedLegacy = baseProof({
      qualification: legacyProofQualification(),
      authoritativeValidation: undefined,
      independentAcceptance: undefined,
    })
    expect(proofBlockers(trustedLegacy, item()).join(' ')).toContain(
      'legacy-trusted-migration qualification is not verified',
    )
    const trustOptions = { trustedLegacyQualification: true }
    expect(proofBlockers(trustedLegacy, item(), trustOptions)).toEqual([])
    expect(deriveStatus(item({ proof: trustedLegacy }), [], [], trustOptions).status).toBe(
      'verified',
    )
    expect(
      deriveBoardState(item({ proof: trustedLegacy }), undefined, [], [], trustOptions).column,
    ).toBe('done')
  })

  it('blocks failed acceptance cases and a failed overall outcome', () => {
    const failed = acceptanceEvidenceFixture({ outcome: 'failed' })
    const proof = baseProof({ independentAcceptance: failed })
    const blockers = proofBlockers(proof, item())
    expect(failing(blockers, 'independent acceptance evidence failed')).toBe(true)
    expect(
      failing(blockers, 'independent acceptance case "case-zoom-follows-pointer" failed'),
    ).toBe(true)
    expect(deriveBoardState(item({ proof }), undefined).column).toBe('blocked')
  })

  it('blocks non-verifier attribution and non-verifier suite authorship', () => {
    const evidence = acceptanceEvidenceFixture()
    const forgedVerifier = {
      ...evidence,
      verifier: {
        ...evidence.verifier,
        identityKind: 'agent' as const,
        gateRecord: { ...evidence.verifier.gateRecord, identityKind: 'agent' as const },
      },
    } as unknown as ProofRecord['independentAcceptance']
    const blockers = proofBlockers(baseProof({ independentAcceptance: forgedVerifier }), item())
    expect(failing(blockers, 'not attributed to a verifier identity')).toBe(true)
    const manifest = evidence.suite.manifest
    const badAuthor = {
      ...evidence,
      suite: {
        ...evidence.suite,
        manifest: {
          ...manifest,
          authoredBy: { ...manifest.authoredBy, identityKind: 'agent' as const },
        },
      },
    } as unknown as ProofRecord['independentAcceptance']
    const manifestBlockers = proofBlockers(baseProof({ independentAcceptance: badAuthor }), item())
    expect(failing(manifestBlockers, 'was not authored by a verifier identity')).toBe(true)
    expect(failing(manifestBlockers, 'manifest hash does not match')).toBe(true)
  })

  it('blocks suite manifest hash, version and case mismatches', () => {
    const digestBroken = acceptanceEvidenceFixture({ breakManifestDigest: true })
    expect(
      failing(
        proofBlockers(baseProof({ independentAcceptance: digestBroken }), item()),
        'manifest hash does not match its contents',
      ),
    ).toBe(true)
    const evidence = acceptanceEvidenceFixture()
    const wrongVersion = {
      ...evidence,
      suite: { ...evidence.suite, version: 2 },
    } as unknown as ProofRecord['independentAcceptance']
    expect(
      failing(
        proofBlockers(baseProof({ independentAcceptance: wrongVersion }), item()),
        'does not match its manifest',
      ),
    ).toBe(true)
    const otherCase = acceptanceEvidenceFixture({
      criteria: ['zoom-follows-pointer', 'second'],
      scope: { items: [{ itemId: 'F-001', criteriaRevision: 1 }] },
    })
    const trimmed = {
      ...evidence,
      suite: {
        ...evidence.suite,
        manifest: { ...evidence.suite.manifest, cases: otherCase.suite.manifest.cases },
      },
    } as unknown as ProofRecord['independentAcceptance']
    const blockers = proofBlockers(baseProof({ independentAcceptance: trimmed }), item())
    expect(failing(blockers, 'was not executed')).toBe(true)
    expect(failing(blockers, 'manifest hash does not match')).toBe(true)
  })

  it('blocks target revision and validation configuration mismatches', () => {
    const targetMismatch = acceptanceEvidenceFixture({
      target: { treeHash: '0'.repeat(64) },
    })
    expect(
      failing(
        proofBlockers(baseProof({ independentAcceptance: targetMismatch }), item()),
        'not bound to the proof-bound target implementation revision',
      ),
    ).toBe(true)
    const evidence = acceptanceEvidenceFixture()
    const configMismatch = {
      ...evidence,
      validationConfig: {
        ...evidence.validationConfig,
        digest: '1'.repeat(64),
      },
    } as unknown as ProofRecord['independentAcceptance']
    const blockers = proofBlockers(baseProof({ independentAcceptance: configMismatch }), item())
    expect(failing(blockers, 'validation configuration digest does not match')).toBe(true)
    expect(failing(blockers, 'bound to a different validation configuration than the proof')).toBe(
      true,
    )
  })

  it('blocks missing, stale and unmatched criterion coverage against the approved criteria revision', () => {
    const evidence = acceptanceEvidenceFixture()
    const uncovered = {
      ...evidence,
      criterionCoverage: evidence.criterionCoverage.map((entry) => ({
        ...entry,
        covered: false,
        caseIds: [],
      })),
    } as unknown as ProofRecord['independentAcceptance']
    expect(
      failing(
        proofBlockers(baseProof({ independentAcceptance: uncovered }), item()),
        'does not cover criterion "zoom-follows-pointer"',
      ),
    ).toBe(true)
    const missingCoverage = {
      ...evidence,
      criterionCoverage: [],
    } as unknown as ProofRecord['independentAcceptance']
    expect(
      failing(
        proofBlockers(baseProof({ independentAcceptance: missingCoverage }), item()),
        'does not cover approved criterion "zoom-follows-pointer"',
      ),
    ).toBe(true)
    const nextCriteria: PortItem['criteria'] = {
      revision: 2,
      entries: [
        ...(item().criteria?.entries ?? []),
        {
          id: 'new-criterion',
          tier: 'tier3',
          currentBehaviour: 'new source behaviour',
          expectedBehaviour: 'new source behaviour',
          evidence: ['agent-desk:File/src/app.py'],
        },
      ],
      advisorNotes: [],
      approval: { revision: 2, by: 'owner', at: ISO },
    }
    const stale = item({ criteria: nextCriteria, proof: baseProof() })
    expect(criteriaGate(stale.criteria).passes).toBe(true)
    const blockers = proofBlockers(stale.proof as ProofRecord, stale)
    expect(failing(blockers, 'stale')).toBe(true)
    expect(failing(blockers, 'does not cover approved criterion "new-criterion"')).toBe(true)
    expect(deriveStatus(stale, []).status).toBe('inreview')
  })

  it('blocks false observed source equivalence when a reference output was inferred', () => {
    const inferred = acceptanceEvidenceFixture({ inferredReference: true })
    expect(inferred.sourceEquivalence).toBe('inferred-from-specification')
    expect(proofBlockers(baseProof({ independentAcceptance: inferred }), item())).toEqual([])
    const falseClaim = {
      ...inferred,
      sourceEquivalence: 'observed-from-source' as const,
    } as unknown as ProofRecord['independentAcceptance']
    expect(
      failing(
        proofBlockers(baseProof({ independentAcceptance: falseClaim }), item()),
        'claims observed source equivalence while reference outputs were inferred',
      ),
    ).toBe(true)
    const claimedObserved = {
      ...inferred,
      referenceProvenance: inferred.referenceProvenance.map((entry) => ({
        ...entry,
        equivalenceClaim: 'independently-observed-from-source' as const,
      })),
    } as unknown as ProofRecord['independentAcceptance']
    expect(
      failing(
        proofBlockers(baseProof({ independentAcceptance: claimedObserved }), item()),
        'infers an inferred reference fixture claims independently observed source equivalence',
      ) ||
        failing(
          proofBlockers(baseProof({ independentAcceptance: claimedObserved }), item()),
          'an inferred reference fixture claims independently observed source equivalence',
        ),
    ).toBe(true)
  })

  it('blocks new proofs lacking both the implementation validation binding and independent acceptance', () => {
    const missing = baseProof({
      authoritativeValidation: undefined,
      independentAcceptance: undefined,
    })
    const blockers = proofBlockers(missing, item())
    expect(blockers).toContain('implementation validation binding is missing')
    expect(blockers).toContain('independent acceptance evidence is missing')
    expect(deriveBoardState(item({ proof: missing }), undefined).column).toBe('blocked')
    const historical = baseProof({
      authoritativeValidation: undefined,
      independentAcceptance: undefined,
    })
    expect(proofBlockers(historical, item())).toEqual([
      'implementation validation binding is missing',
      'independent acceptance evidence is missing',
    ])
  })

  it('blocks coverage entries whose caseIds do not trace the covered criterion', () => {
    const evidence = acceptanceEvidenceFixture()
    const wrongCase = {
      ...evidence,
      criterionCoverage: evidence.criterionCoverage.map((entry) => ({
        ...entry,
        caseIds: ['unrelated-case'],
      })),
    } as unknown as ProofRecord['independentAcceptance']
    const blockers = proofBlockers(baseProof({ independentAcceptance: wrongCase }), item())
    expect(blockers.join(' ')).toContain('names unexecuted case unrelated-case')
  })

  it('blocks observed references that are not bound to a pinned sourceEvidence entry', () => {
    const evidence = acceptanceEvidenceFixture({ inferredReference: true })
    const observed = {
      ...evidence,
      sourceEquivalence: 'observed-from-source',
      referenceProvenance: [
        {
          origin: 'case',
          id: 'case-zoom-follows-pointer',
          provenance: 'observed-from-source',
          equivalenceClaim: 'independently-observed-from-source',
          sourceEvidence: 'nonexistent:File/does-not-exist',
        },
      ],
      results: {
        ...evidence.results,
        cases: evidence.results.cases.map((entry) => ({
          ...entry,
          reference: {
            output: '42',
            provenance: 'observed-from-source',
            deterministic: true,
            equivalenceClaim: 'independently-observed-from-source',
            sourceEvidence: 'nonexistent:File/does-not-exist',
          },
        })),
      },
    } as unknown as ProofRecord['independentAcceptance']
    const blockers = proofBlockers(baseProof({ independentAcceptance: observed }), item())
    expect(blockers.join(' ')).toContain('names unbound source evidence')
    expect(blockers.join(' ')).toContain(
      'claims observed source evidence without a verified pinned binding',
    )
  })

  it('blocks coverage whose executed case criterion refs omit the covered criterion', () => {
    const evidence = acceptanceEvidenceFixture()
    const mismatched = {
      ...evidence,
      results: {
        ...evidence.results,
        cases: evidence.results.cases.map((entry) => ({
          ...entry,
          criterionRefs: [{ itemId: 'F-001', criterionId: 'other-criterion' }],
        })),
      },
    } as unknown as ProofRecord['independentAcceptance']
    const blockers = proofBlockers(baseProof({ independentAcceptance: mismatched }), item())
    expect(blockers.join(' ')).toContain('which does not trace that criterion')
  })
})
