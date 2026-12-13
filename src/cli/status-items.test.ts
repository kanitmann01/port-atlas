import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { REGISTRY_DIR } from '../core/workspace/config.ts'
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
})
