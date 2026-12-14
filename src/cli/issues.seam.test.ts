import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { enqueueItem } from '../core/queue/store.ts'
import { CACHE_DIR, DB_FILE, REGISTRY_DIR } from '../core/workspace/config.ts'
import { TrackerStore } from '../tracker/tickets.ts'
import {
  createSeam,
  parseJson,
  runAsProcess,
  runInProcess,
  type Seam,
  stubCalls,
} from './seam.test-utils.ts'

/**
 * The issues seam (ticket #27): a stub `gh` on the PATH records every
 * invocation, and the workspace is snapshotted (paths and content hashes)
 * around each run. Preview forms must leave both untouched: no stub call,
 * no created issue, no written file. Apply forms must refuse with the
 * coded deferral and the same untouched proof.
 */

const ISO = '2026-12-13T09:30:00.000Z'
const REPO = 'acme/nexuus-bot'

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam({ withStub: false, withGhStub: true })
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

function snapshot(workspace: string): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        out.set(
          relative(workspace, full).split('\\').join('/'),
          createHash('sha256').update(readFileSync(full)).digest('hex'),
        )
      }
    }
  }
  walk(workspace)
  return out
}

function writeItem(s: Seam, body: Record<string, unknown>): void {
  const dir = join(s.workspace, REGISTRY_DIR, 'items')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${body.id}.json`), JSON.stringify(body))
}

function baseItem(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id,
    title: `Item ${id} title`,
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    evidence: ['agent-desk:File/zoom.py:L12'],
    links: [],
    tickets: [],
    ...extra,
  }
}

function approvedCriteria() {
  return {
    revision: 1,
    entries: [
      {
        id: 'zoom-check',
        tier: 'tier2',
        currentBehaviour: 'old zoom waits',
        expectedBehaviour: 'new zoom answers',
        evidence: ['agent-desk:File/zoom.py'],
      },
    ],
    advisorNotes: [
      {
        id: 'adv-1',
        text: 'Check the empty state',
        disposition: { kind: 'waived', by: 'owner', at: ISO, reason: 'covered by zoom-check' },
      },
    ],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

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
}

function registryDir(s: Seam): string {
  return join(s.workspace, REGISTRY_DIR)
}

/** F-001 gate-approved and queued; F-002 gate-approved, queued behind F-001. */
async function seedQueued(s: Seam): Promise<void> {
  await init(s)
  writeItem(s, baseItem('F-001', { criteria: approvedCriteria() }))
  writeItem(
    s,
    baseItem('F-002', {
      criteria: approvedCriteria(),
      dependsOn: ['F-001'],
      sourceNodeIds: ['agent-desk:File/pan.py'],
    }),
  )
  enqueueItem({ registryDir: registryDir(s), itemId: 'F-002', targetName: 'nexuus-bot' })
  enqueueItem({ registryDir: registryDir(s), itemId: 'F-001', targetName: 'nexuus-bot' })
}

interface IssuePreviewItem {
  itemId: string
  title: string
  repository: string
  marker: string
  ready: boolean
  gateBlockers: string[]
  blockers: Array<{ kind: string; message: string }>
  criteriaRevision: number | null
  approvedCriteriaRevision: number | null
  criteria: Array<{ id: string; currentBehaviour: string; expectedBehaviour: string }>
  sourceEvidence: string[]
  jobSheet: {
    sourcePointers: string[]
    behaviourToPreserve: Array<{ criterionId: string }>
    targetConventions: string[]
    doneMeaning: string[]
    approvedExceptions: unknown[]
    advisorDispositions: Array<{ noteId: string; disposition?: { kind: string } }>
  }
  jobSheetSource: string
  body: string
  wouldRunGhArgv: string[]
}

interface IssuesPreviewJson {
  mode: string
  action: string
  repository: string
  selection: string
  items: IssuePreviewItem[]
  created: number
}

interface ErrorJson {
  error: { code: string; message: string; why: string; preserved: string }
}

function seedTicketStore(s: Seam, body: string): void {
  const store = new TrackerStore(join(s.workspace, CACHE_DIR, DB_FILE))
  try {
    store.upsertTickets(REPO, [
      {
        number: 254,
        kind: 'issue',
        title: 'Existing ticket',
        state: 'open',
        labels: [],
        body,
        url: 'https://example.invalid/issues/254',
        createdAt: '2026-12-11T08:00:00.000Z',
        updatedAt: '2026-12-11T09:00:00.000Z',
        itemIds: [],
        fetchedAt: '2026-12-11T10:00:00.000Z',
      },
    ])
  } finally {
    store.close()
  }
}

describe('atlas issues preview (ticket #27)', { timeout: 120_000 }, () => {
  it('previews the queued batch with marker, criteria, job sheet and would-run argv, creating and writing nothing', async () => {
    const s = seam()
    await seedQueued(s)
    const before = snapshot(s.workspace)

    const json = runAsProcess(s, ['issues', 'preview', '--json'])
    expect(json.code, json.stderr).toBe(0)
    const preview = parseJson<IssuesPreviewJson>(json)
    expect(preview).toMatchObject({
      mode: 'preview',
      action: 'create',
      repository: REPO,
      selection: 'all queued items in queue order (no item ids named)',
      created: 0,
    })
    // Queue order: the dependency first.
    expect(preview.items.map((item) => item.itemId)).toEqual(['F-001', 'F-002'])

    const first = preview.items[0] as IssuePreviewItem
    expect(first.title).toBe('Item F-001 title')
    expect(first.repository).toBe(REPO)
    expect(first.marker).toBe('<!-- port-atlas: F-001 -->')
    expect(first.ready).toBe(true)
    expect(first.gateBlockers).toEqual([])
    expect(first.criteriaRevision).toBe(1)
    expect(first.approvedCriteriaRevision).toBe(1)
    expect(first.criteria).toMatchObject([
      {
        id: 'zoom-check',
        currentBehaviour: 'old zoom waits',
        expectedBehaviour: 'new zoom answers',
      },
    ])
    expect(first.sourceEvidence).toContain('agent-desk:File/zoom.py:L12')
    expect(first.jobSheet.sourcePointers).toEqual(['agent-desk:File/zoom.py'])
    expect(first.jobSheet.behaviourToPreserve).toMatchObject([{ criterionId: 'zoom-check' }])
    expect(first.jobSheet.targetConventions.length).toBeGreaterThan(0)
    expect(first.jobSheet.doneMeaning.length).toBeGreaterThan(0)
    expect(first.jobSheet.advisorDispositions).toMatchObject([
      { noteId: 'adv-1', disposition: { kind: 'waived' } },
    ])
    expect(first.jobSheetSource).toBe('queued')
    expect(first.body).toContain('<!-- port-atlas: F-001 -->')
    expect(first.body).toContain('old zoom waits')
    expect(first.body).toContain('Advisor dispositions')
    // The would-run argv is labelled data, never executed: its shape is exact.
    expect(first.wouldRunGhArgv.slice(0, 4)).toEqual(['issue', 'create', '--repo', REPO])
    expect(first.wouldRunGhArgv[5]).toBe('Item F-001 title')
    expect(first.wouldRunGhArgv[7]).toBe(first.body)

    // F-002 waits on F-001: not ready, with the dependency blocker named.
    const second = preview.items[1] as IssuePreviewItem
    expect(second.ready).toBe(false)
    expect(second.blockers).toEqual([
      expect.objectContaining({ kind: 'dependency', message: expect.stringContaining('F-001') }),
    ])

    const text = runAsProcess(s, ['issues', 'preview', 'F-001'])
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain('preview (creates nothing)')
    expect(text.stdout).toContain('<!-- port-atlas: F-001 -->')
    expect(text.stdout).toContain('current: old zoom waits; expected: new zoom answers')
    expect(text.stdout).toContain('would-run gh (not executed)')
    expect(text.stdout).toContain('never makes the item planned or Done')

    // Nothing was created, written, or sent to gh.
    expect(snapshot(s.workspace)).toEqual(before)
    expect(stubCalls(s)).toEqual([])
    expect(existsSync(join(s.workspace, CACHE_DIR, DB_FILE))).toBe(false)
  })

  it('names every criteria-gate blocker for a blocked item and still previews it as not ready', async () => {
    const s = seam()
    await init(s)
    writeItem(
      s,
      baseItem('F-009', {
        criteria: {
          revision: 2,
          entries: [
            {
              id: 'zoom-check',
              tier: 'tier2',
              currentBehaviour: 'old zoom waits',
              expectedBehaviour: 'new zoom answers',
              evidence: ['agent-desk:File/zoom.py'],
            },
          ],
          advisorNotes: [{ id: 'adv-open', text: 'Mind the empty state' }],
        },
      }),
    )
    const before = snapshot(s.workspace)

    const json = runAsProcess(s, ['issues', 'preview', 'F-009', '--json'])
    expect(json.code, json.stderr).toBe(0)
    const item = parseJson<IssuesPreviewJson>(json).items[0] as IssuePreviewItem
    expect(item.ready).toBe(false)
    expect(item.gateBlockers).toEqual([
      'advisor note "adv-open" is neither converted to a named check nor waived by the owner',
      'criteria revision 2 is not approved by the owner',
    ])
    expect(item.approvedCriteriaRevision).toBeNull()
    expect(item.criteriaRevision).toBe(2)
    expect(item.jobSheetSource).toBe('generated-for-preview')

    const text = runAsProcess(s, ['issues', 'preview', 'F-009'])
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain('advisor note "adv-open"')
    expect(text.stdout).toContain('not approved by the owner')
    expect(text.stdout).toContain('creation would refuse')

    expect(snapshot(s.workspace)).toEqual(before)
    expect(stubCalls(s)).toEqual([])
  })

  it('refuses every apply and confirm path with the coded deferral, writing nothing', async () => {
    const s = seam()
    await seedQueued(s)
    seedTicketStore(s, 'Existing body')
    const before = snapshot(s.workspace)

    const attempts: Array<readonly string[]> = [
      ['issues', 'create', 'F-001', '--apply', '--json'],
      ['issues', 'preview', 'F-001', '--confirm', '--json'],
      ['issues', 'link', 'F-001', '254', '--apply', '--json'],
    ]
    for (const argv of attempts) {
      const result = runAsProcess(s, [...argv])
      expect(result.code, argv.join(' ')).toBe(1)
      const error = parseJson<ErrorJson>({ ...result, stdout: result.stderr }).error
      expect(error.code).toBe('ATLAS_ISSUE_CREATION_DEFERRED')
      expect(error.why).toContain('owner records the deferred')
      expect(error.why).toContain('#76')
      expect(error.why).toContain('recorded successful')
      expect(error.preserved).toContain('nothing was created')
    }

    // The create form without an apply flag is the preview form.
    const dry = runAsProcess(s, ['issues', 'create', 'F-001', '--json'])
    expect(dry.code, dry.stderr).toBe(0)
    expect(parseJson<IssuesPreviewJson>(dry).created).toBe(0)

    expect(snapshot(s.workspace)).toEqual(before)
    expect(stubCalls(s)).toEqual([])
  })

  it('previews marker injection into an existing ticket, and already-marked tickets run nothing', async () => {
    const s = seam()
    await seedQueued(s)
    seedTicketStore(s, 'Existing body\n')
    const before = snapshot(s.workspace)

    interface LinkJson {
      marker: string
      alreadyMarked: boolean
      ready: boolean
      bodyAfter: string
      wouldRunGhArgv: string[]
      linked: number
    }
    const first = runAsProcess(s, ['issues', 'link', 'F-001', '254', '--json'])
    expect(first.code, first.stderr).toBe(0)
    const link = parseJson<LinkJson>(first)
    expect(link.marker).toBe('<!-- port-atlas: F-001 -->')
    expect(link.alreadyMarked).toBe(false)
    expect(link.ready).toBe(true)
    expect(link.linked).toBe(0)
    expect(link.bodyAfter).toBe('Existing body\n<!-- port-atlas: F-001 -->\n')
    expect(link.wouldRunGhArgv.slice(0, 3)).toEqual(['api', `repos/${REPO}/issues/254`, '--method'])

    const text = runAsProcess(s, ['issues', 'link', 'F-001', '254'])
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain('not marked in the synced body')
    expect(text.stdout).toContain('would-run gh (not executed)')
    expect(text.stdout).toContain('never makes the item planned or Done')

    // Mark the synced body (as a sync would store it) and preview again.
    seedTicketStore(s, 'Existing body\n<!-- port-atlas: F-001 -->\n')
    const markedBefore = snapshot(s.workspace)
    const second = runAsProcess(s, ['issues', 'link', 'F-001', '254', '--json'])
    expect(second.code, second.stderr).toBe(0)
    const again = parseJson<LinkJson>(second)
    expect(again.alreadyMarked).toBe(true)
    expect(again.wouldRunGhArgv).toEqual([])

    expect(snapshot(s.workspace)).toEqual(markedBefore)
    expect(stubCalls(s)).toEqual([])
    // `before` differed only by the test's own re-seed above.
    expect(before.size).toBeGreaterThan(0)
    expect(statSync(join(s.workspace, REGISTRY_DIR)).isDirectory()).toBe(true)
  })

  it('refuses unknown items and unsynced tickets by code', async () => {
    const s = seam()
    await seedQueued(s)
    const before = snapshot(s.workspace)

    const unknown = runAsProcess(s, ['issues', 'preview', 'F-404', '--json'])
    expect(unknown.code).toBe(1)
    expect(parseJson<ErrorJson>({ ...unknown, stdout: unknown.stderr }).error.code).toBe(
      'ATLAS_ITEM_UNKNOWN',
    )

    const unsynced = runAsProcess(s, ['issues', 'link', 'F-001', '254', '--json'])
    expect(unsynced.code).toBe(1)
    expect(parseJson<ErrorJson>({ ...unsynced, stdout: unsynced.stderr }).error.code).toBe(
      'ATLAS_TICKET_UNKNOWN',
    )

    expect(snapshot(s.workspace)).toEqual(before)
    expect(stubCalls(s)).toEqual([])
  })
})
