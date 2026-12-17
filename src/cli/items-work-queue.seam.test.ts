import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateLegacyProofQualification } from '../core/board/qualification.ts'
import { savePortItem } from '../core/registry/items.ts'
import { REGISTRY_DIR } from '../core/workspace/config.ts'
import { legacyProofQualification } from '../testing/acceptance-fixture.ts'
import { createSeam, parseJson, runAsProcess, runInProcess, type Seam } from './seam.test-utils.ts'

const ISO = '2026-12-13T09:30:00.000Z'

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

interface ItemJson {
  itemId: string
  status: string
  boardColumn: string | null
  decisionRefs: string[]
  who: string | null
  proofDigest: string | null
  proof: { ownerConfirmation?: { by: string; at: string } } | null
}

interface StatusJson {
  counts: {
    lifecycle: Record<string, number>
    boardColumn: Record<string, number>
    queueState: Record<string, number>
    area: Record<string, number>
    perTier: Record<string, Record<string, number>>
  }
  item?: ItemJson
}

function approvedCriteria() {
  return {
    revision: 1,
    entries: [
      {
        id: 'ask-answers',
        tier: 'tier2',
        currentBehaviour: 'Ask waits for the provider',
        expectedBehaviour: 'Ask answers from new code',
        evidence: ['agent-desk:File/ask.py'],
      },
    ],
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function completeProofWithoutConfirmation() {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'ask answers', result: 'passed', evidence: 'pr-1 output' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched',
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 120, testLoc: 80 },
    qualification: legacyProofQualification(),
  }
}

function writeItem(s: Seam, body: Record<string, unknown>): void {
  const dir = join(s.workspace, REGISTRY_DIR, 'items')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${body.id}.json`), JSON.stringify(body))
  savePortItem(join(s.workspace, REGISTRY_DIR), body as never)
  const proof = body.proof as { qualification?: { policy?: string } } | undefined
  if (proof?.qualification?.policy === 'legacy-trusted-migration') {
    migrateLegacyProofQualification({
      registryDir: join(s.workspace, REGISTRY_DIR),
      itemId: String(body.id),
      identity: 'owner',
      by: 'owner',
    })
  }
}

function readItem(s: Seam, id: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(s.workspace, REGISTRY_DIR, 'items', `${id}.json`), 'utf8'),
  ) as Record<string, unknown>
}

function readEvents(s: Seam): string {
  try {
    return readFileSync(join(s.workspace, REGISTRY_DIR, 'events.jsonl'), 'utf8')
  } catch {
    return ''
  }
}

let ownerCredential = ''

async function init(s: Seam): Promise<void> {
  const result = await runInProcess(s, [
    'init',
    '--source',
    s.source,
    '--target',
    s.target,
    '--owner',
    'acme',
    '--json',
  ])
  expect(result.code, result.stderr).toBe(0)
  ownerCredential = parseJson<{ ownerCredential?: string }>(result).ownerCredential ?? ''
  expect(ownerCredential).toBeTruthy()
}

function withCredential(s: Seam): NodeJS.ProcessEnv {
  return { ...s.env, ATLAS_IDENTITY_CREDENTIAL: ownerCredential }
}

describe('the item work-queue CLI seam (ticket #16)', { timeout: 60_000 }, () => {
  it('records a skip with its decision reference as a real process, and refuses one without', async () => {
    const s = seam()
    await init(s)
    writeItem(s, {
      schemaVersion: 1,
      id: 'F-201',
      title: 'Old export',
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:Route/api/ask'],
      links: [],
      tickets: [],
    })

    // No decision reference: refused, writing nothing in item or log.
    const refused = await runInProcess(
      s,
      ['item', 'skip', 'F-201', '--by', 'owner'],
      withCredential(s),
    )
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('ATLAS_ITEM_SKIP_REFERENCE_REQUIRED')
    expect(readItem(s, 'F-201').decisionRefs).toBeUndefined()
    expect(readEvents(s)).not.toContain('item.skipped')

    // With a reference, as a real node process: persisted and logged.
    const skipped = runAsProcess(
      s,
      ['item', 'skip', 'F-201', '--decision', 'shared:Decision/adr-9', '--by', 'owner'],
      withCredential(s),
    )
    expect(skipped.code, skipped.stderr).toBe(0)
    expect(readItem(s, 'F-201').decisionRefs).toEqual(['shared:Decision/adr-9'])
    const events = readEvents(s)
    expect(events).toContain('item.skipped')
    expect(events).toContain('shared:Decision/adr-9')
    expect(events).toContain('"actor":"owner"')

    const status = await runInProcess(s, ['status', '--item', 'F-201', '--json'])
    expect(status.code, status.stderr).toBe(0)
    const facts = parseJson<StatusJson>(status).item
    expect(facts?.status).toBe('skipped')
    expect(facts?.decisionRefs).toEqual(['shared:Decision/adr-9'])

    // Who is set through the same seam, with the honest label offer.
    const who = await runInProcess(
      s,
      ['item', 'who', 'F-201', '--who', 'agent', '--by', 'owner'],
      withCredential(s),
    )
    expect(who.code, who.stderr).toBe(0)
    expect(who.stdout).toContain('ready-for-agent')
    expect(who.stdout).toContain('not available in this build')
    expect(readItem(s, 'F-201').who).toBe('agent')
    expect(readEvents(s)).toContain('item.whoSet')
  })

  it('refuses a stale proof digest on confirm-done writing nothing, then confirms with the current digest', async () => {
    const s = seam()
    await init(s)
    writeItem(s, {
      schemaVersion: 1,
      id: 'F-202',
      title: 'Ask answers',
      area: 'Ask',
      parity: 'full',
      sourceNodeIds: ['agent-desk:Route/api/ask'],
      links: [],
      tickets: [],
      criteria: approvedCriteria(),
      proof: completeProofWithoutConfirmation(),
    })

    const before = await runInProcess(s, ['status', '--item', 'F-202', '--json'])
    expect(before.code, before.stderr).toBe(0)
    const digest = parseJson<StatusJson>(before).item?.proofDigest
    expect(digest).toBeTruthy()

    const stale = await runInProcess(
      s,
      [
        'item',
        'confirm-done',
        'F-202',
        '--by',
        'owner',
        '--proof-digest',
        'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      ],
      withCredential(s),
    )
    expect(stale.code).toBe(1)
    expect(stale.stderr).toContain('ATLAS_BOARD_STALE_PROOF_DIGEST')
    const proofAfterStale = readItem(s, 'F-202').proof as Record<string, unknown>
    expect(proofAfterStale.ownerConfirmation).toBeUndefined()
    expect(readEvents(s)).not.toContain('board.doneConfirmed')

    const confirmed = await runInProcess(
      s,
      [
        'item',
        'confirm-done',
        'F-202',
        '--by',
        'owner',
        '--proof-digest',
        digest as string,
        '--json',
      ],
      withCredential(s),
    )
    expect(confirmed.code, confirmed.stderr).toBe(0)
    const proofAfter = readItem(s, 'F-202').proof as {
      ownerConfirmation?: { by: string }
    }
    expect(proofAfter.ownerConfirmation?.by).toBe('owner')
    expect(readEvents(s)).toContain('board.doneConfirmed')

    // Counts by lifecycle, board column, queue state, area, and per-tier.
    const report = await runInProcess(s, ['status', '--json'])
    expect(report.code, report.stderr).toBe(0)
    const counts = parseJson<StatusJson>(report).counts
    expect(counts.lifecycle.verified).toBe(1)
    expect(counts.boardColumn.done).toBe(1)
    expect(counts.queueState['not-queued']).toBe(1)
    expect(counts.area.Ask).toBe(1)
    expect(counts.perTier.tier0?.matched).toBe(1)
    const text = await runInProcess(s, ['status'])
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain('counts     lifecycle')
    expect(text.stdout).toContain('counts     per-tier')
  })
})
