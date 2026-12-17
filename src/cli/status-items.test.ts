import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateLegacyProofQualification } from '../core/board/qualification.ts'
import { savePortItem } from '../core/registry/items.ts'
import { REGISTRY_DIR } from '../core/workspace/config.ts'
import { ownerInapplicabilityGateRecord } from '../testing/inapplicability-fixture.ts'
import { legacyProofQualification } from '../testing/acceptance-fixture.ts'
import { normalizedLeannessFixture } from '../testing/leanness-fixture.ts'
import { createSeam, parseJson, runInProcess, type Seam } from './seam.test-utils.ts'

const ISO = '2026-12-10T09:30:00.000Z'

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

interface ItemStatusJson {
  id: string
  status: string
  reason: string
  done: boolean
  excepted: boolean
}

interface StatusWithItemsJson {
  items: ItemStatusJson[]
  itemCounts: { total: number; done: number; excepted: number; notDone: number }
}

function tiers(outcome: 'matched' | 'excepted') {
  return (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
    tier,
    outcome: tier === 'tier3' ? outcome : ('matched' as const),
    sourcePointer: `agent-desk:${tier}`,
    targetPointer: `nexuus-bot:${tier}`,
  }))
}

function writeItem(s: Seam, id: string, proof: Record<string, unknown>): void {
  const dir = join(s.workspace, REGISTRY_DIR, 'items')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({
      schemaVersion: 1,
      id,
      title: `Item ${id}`,
      area: 'Ask',
      parity: 'full',
      sourceNodeIds: ['agent-desk:Route/api/ask'],
      links: [],
      tickets: [],
      proof,
    }),
  )
  savePortItem(join(s.workspace, REGISTRY_DIR), {
    schemaVersion: 1,
    id,
    title: `Item ${id}`,
    area: 'Ask',
    parity: 'full',
    sourceNodeIds: ['agent-desk:Route/api/ask'],
    links: [],
    tickets: [],
    proof,
  } as never)
  if (proof.qualification !== undefined) {
    migrateLegacyProofQualification({
      registryDir: join(s.workspace, REGISTRY_DIR),
      itemId: id,
      identity: 'owner',
      by: 'owner',
    })
  }
}

function completeProof(): Record<string, unknown> {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'ask returns an answer', result: 'passed', evidence: 'pr-1 output' },
    ],
    tiers: tiers('excepted'),
    exceptions: [
      {
        tier: 'tier3',
        sourceBehaviour: 'the old flow waits for the provider',
        targetDifference: 'the new flow reads a local cache first',
        reason: 'offline use',
        approver: 'Dana',
      },
    ],
    leanness: { singleUseHelpers: [], productionLoc: 120, testLoc: 80 },
    ownerConfirmation: { by: 'Dana', at: ISO },
    qualification: legacyProofQualification(),
  }
}

describe('atlas status with registry items', { timeout: 30_000 }, () => {
  it('shows a proved item as verified and a blocked proof with its reason', async () => {
    const s = seam()
    const init = await runInProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--owner',
      'acme',
      '--json',
    ])
    expect(init.code, init.stderr).toBe(0)
    writeItem(s, 'F-012', completeProof())
    writeItem(s, 'F-013', {
      ...completeProof(),
      exceptions: [],
      tiers: tiers('matched'),
      behaviourChecks: [
        { kind: 'unit', name: 'ask returns an answer', result: 'failed', evidence: 'pr-2 output' },
      ],
    })

    const json = await runInProcess(s, ['status', '--json'])
    expect(json.code, json.stderr).toBe(0)
    const report = parseJson<StatusWithItemsJson>(json)
    expect(report.items).toHaveLength(2)
    const done = report.items.find((item) => item.id === 'F-012')
    expect(done?.status).toBe('verified')
    expect(done?.done).toBe(true)
    expect(done?.excepted).toBe(true)
    const blocked = report.items.find((item) => item.id === 'F-013')
    expect(blocked?.status).not.toBe('verified')
    expect(blocked?.done).toBe(false)
    expect(blocked?.reason).toContain('ask returns an answer')
    expect(blocked?.reason).toContain('failed')
    expect(report.itemCounts).toEqual({ total: 2, done: 1, excepted: 1, notDone: 1 })

    const text = await runInProcess(s, ['status'])
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain('F-012')
    expect(text.stdout).toContain('verified')
    expect(text.stdout).toContain('excepted')
    expect(text.stdout).toContain('F-013')
    expect(text.stdout).toContain('Not done:')
  })

  it('counts the six D35 outcomes and labels a historical legacy excepted extraction gap', async () => {
    const s = seam()
    const init = await runInProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--owner',
      'acme',
      '--json',
    ])
    expect(init.code, init.stderr).toBe(0)
    writeItem(s, 'F-014', {
      ...completeProof(),
      exceptions: [],
      tiers: [
        {
          tier: 'tier0',
          outcome: 'genuinely-not-applicable',
          sourcePointer: 'agent-desk:File/src/lib.py',
          rationale: 'a library repository has no user-facing capability layer',
          inapplicability: {
            basis: 'no-capability-layer',
            evidence: ['agent-desk:File/src/lib.py'],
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
        { tier: 'tier3', outcome: 'missing', sourcePointer: 'agent-desk:DataPoint/zoom' },
      ],
    })
    writeItem(s, 'F-015', {
      ...completeProof(),
      tiers: [
        {
          tier: 'tier0',
          outcome: 'excepted',
          sourcePointer: 'agent-desk:File/parser.py',
          targetPointer: 'nexuus-bot:File/parser.ts',
        },
        {
          tier: 'tier1',
          outcome: 'matched',
          sourcePointer: 'agent-desk:tier1',
          targetPointer: 'nexuus-bot:tier1',
        },
        {
          tier: 'tier2',
          outcome: 'matched',
          sourcePointer: 'agent-desk:tier2',
          targetPointer: 'nexuus-bot:tier2',
        },
        {
          tier: 'tier3',
          outcome: 'matched',
          sourcePointer: 'agent-desk:tier3',
          targetPointer: 'nexuus-bot:tier3',
        },
      ],
      exceptions: [
        {
          tier: 'tier0',
          sourceBehaviour: 'source tier not extracted',
          targetDifference: 'target tier not extracted',
          reason: 'tier not present in source/target extraction',
          approver: 'Dana',
        },
      ],
    })
    const json = await runInProcess(s, ['status', '--json'])
    expect(json.code, json.stderr).toBe(0)
    const report = parseJson<
      StatusWithItemsJson & { counts: { perTier: Record<string, Record<string, number>> } }
    >(json)
    expect(report.items.find((item) => item.id === 'F-014')?.done).toBe(false)
    expect(report.items.find((item) => item.id === 'F-015')?.reason).toContain(
      'legacy excepted for an extraction gap',
    )
    expect(report.counts.perTier.tier2?.['extraction-unavailable']).toBe(1)
    expect(report.counts.perTier.tier0?.excepted).toBe(1)

    const single = await runInProcess(s, ['status', '--item', 'F-015'])
    expect(single.code, single.stderr).toBe(0)
    expect(single.stdout).toContain('legacy extraction gap, not reclassified')
  })

  it('shows no items when the registry holds none', async () => {
    const s = seam()
    const init = await runInProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--owner',
      'acme',
      '--json',
    ])
    expect(init.code, init.stderr).toBe(0)
    const json = await runInProcess(s, ['status', '--json'])
    expect(json.code, json.stderr).toBe(0)
    const report = parseJson<StatusWithItemsJson>(json)
    expect(report.items).toEqual([])
    expect(report.itemCounts).toEqual({ total: 0, done: 0, excepted: 0, notDone: 0 })
  })
  it('prints normalized leanness lines for a new proof and marks a historical one', async () => {
    const s = seam()
    const init = await runInProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--owner',
      'acme',
      '--json',
    ])
    expect(init.code, init.stderr).toBe(0)
    writeItem(s, 'F-020', {
      ...completeProof(),
      leanness: {
        singleUseHelpers: [],
        productionLoc: 10,
        testLoc: 2,
        normalized: normalizedLeannessFixture(),
      },
    })
    writeItem(s, 'F-021', completeProof())
    const normalizedText = await runInProcess(s, ['status', '--item', 'F-020'])
    expect(normalizedText.code, normalizedText.stderr).toBe(0)
    expect(normalizedText.stdout).toContain('normalized authored 2 file(s)/10 line(s)')
    expect(normalizedText.stdout).toContain('compat     required public API 1, unnecessary 1')
    const historicalText = await runInProcess(s, ['status', '--item', 'F-021'])
    expect(historicalText.code, historicalText.stderr).toBe(0)
    expect(historicalText.stdout).toContain(
      'leanness   normalized measures not recorded (historical proof)',
    )
    const withoutLeanness = completeProof()
    delete withoutLeanness.leanness
    writeItem(s, 'F-022', withoutLeanness)
    const noLeannessText = await runInProcess(s, ['status', '--item', 'F-022'])
    expect(noLeannessText.code, noLeannessText.stderr).toBe(0)
    expect(noLeannessText.stdout).toContain(
      'leanness   not recorded on this proof (historical or incomplete proof)',
    )
  })
})
