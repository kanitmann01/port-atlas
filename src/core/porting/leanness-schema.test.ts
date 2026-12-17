import { describe, expect, it } from 'vitest'
import { leannessSchema, proofRecordSchema } from '../../shared/contracts.ts'
import { normalizedLeannessFixture } from '../../testing/leanness-fixture.ts'
import { workspaceConfigSchema } from '../workspace/config.ts'

function historicalProof() {
  return {
    behaviourChecks: [{ kind: 'unit', name: 'old check', result: 'passed', evidence: 'pr-1' }],
    tiers: [],
    exceptions: [],
    leanness: { singleUseHelpers: ['old-helper'], productionLoc: 12, testLoc: 3 },
  }
}

describe('normalized leanness schema and compatibility declarations', () => {
  it('keeps historical proof records readable without normalized measures', () => {
    const parsed = proofRecordSchema.parse(historicalProof())
    expect(parsed.leanness?.normalized).toBeUndefined()
    expect(parsed.leanness?.singleUseHelpers).toEqual(['old-helper'])
    expect(parsed.leanness?.productionLoc).toBe(12)
  })

  it('accepts a complete normalized leanness record and rejects negative or missing measures', () => {
    const normalized = normalizedLeannessFixture()
    const parsed = leannessSchema.parse({
      singleUseHelpers: [],
      productionLoc: 10,
      testLoc: 2,
      normalized,
    })
    expect(parsed.normalized?.finalTree.authoredImplementation).toEqual({ files: 2, lines: 10 })
    expect(parsed.normalized?.diffChurn.total).toEqual({ added: 20, deleted: 1 })
    expect(
      leannessSchema.safeParse({
        singleUseHelpers: [],
        productionLoc: 0,
        testLoc: 0,
        normalized: {
          ...normalized,
          finalTree: {
            ...normalized.finalTree,
            authoredImplementation: { files: 1, lines: -1 },
          },
        },
      }).success,
    ).toBe(false)
    expect(
      proofRecordSchema.safeParse({
        ...historicalProof(),
        leanness: {
          singleUseHelpers: [],
          productionLoc: 0,
          testLoc: 0,
          normalized: { version: 2 },
        },
      }).success,
    ).toBe(false)
  })

  it('accepts compatibility declarations with a path or name and refuses empty or duplicate entries', () => {
    const repository = (role: 'source' | 'target') => ({
      name: role === 'source' ? 'agent-desk' : 'nexuus-bot',
      path: `../${role}`,
      role,
      github: { owner: 'acme', name: role },
    })
    const base = {
      schemaVersion: 1,
      repositories: [repository('source'), repository('target')],
      adapters: { substrate: 'graphify' },
      runner: 'hermes',
    }
    const contract = (compatibility: unknown) => ({
      ...base,
      porting: {
        authoritativeImplementation: {
          sources: { include: ['src/**/*.ts'] },
          validationCommands: [{ argv: ['node', 'check.cjs'] }],
          runtimeTwins: { patterns: ['**/*.js'] },
          compatibility,
        },
      },
    })
    const valid = workspaceConfigSchema.safeParse(
      contract({
        requiredPublicApi: [
          { name: 'legacyGreet', reason: 'documented compatibility API' },
          { path: 'src/public/**', reason: 'published module' },
        ],
      }),
    )
    expect(valid.success).toBe(true)
    expect(
      workspaceConfigSchema.safeParse(contract({ requiredPublicApi: [{ reason: 'no target' }] }))
        .success,
    ).toBe(false)
    expect(
      workspaceConfigSchema.safeParse(
        contract({ requiredPublicApi: [{ name: 'same' }, { name: 'same' }] }),
      ).success,
    ).toBe(false)
    expect(
      workspaceConfigSchema.safeParse(contract({ requiredPublicApi: [{ path: '**' }] })).success,
    ).toBe(false)
    expect(
      workspaceConfigSchema.safeParse(contract({ requiredPublicApi: [{ path: '**/*' }] })).success,
    ).toBe(false)
    expect(
      workspaceConfigSchema.safeParse(contract({ requiredPublicApi: [{ path: '*.*' }] })).success,
    ).toBe(false)
  })

  it('keeps the legacy proof shape valid with no normalized field', () => {
    const parsed = leannessSchema.parse({ singleUseHelpers: [], productionLoc: 0, testLoc: 0 })
    expect(parsed).toEqual({ singleUseHelpers: [], productionLoc: 0, testLoc: 0 })
  })
})
