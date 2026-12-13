// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { afterAll, describe, expect, it } from 'vitest'
import { BOARD_COLUMN_LABELS, BOARD_COLUMNS } from '../../../src/core/board/derive.ts'
import { savePortItem } from '../../../src/core/registry/items.ts'
import type { Workspace } from '../../../src/core/workspace/config.ts'
import type { CriterionEntry, PortItem } from '../../../src/shared/contracts.ts'
import { STATUSES } from '../../../src/shared/vocab.ts'
import { STATUS_LABELS } from '../kit/StatusTag.tsx'
import { bootConsole, type ConsoleFixture } from '../test/harness.tsx'
import {
  BOARD_COLUMN_IDS,
  BOARD_COLUMN_LABELS as CLIENT_BOARD_COLUMN_LABELS,
  LIFECYCLE_STATUSES,
} from './types.ts'

const ISO = '2026-12-13T00:00:00.000Z'

const ENTRY_ONE: CriterionEntry = {
  id: 'zoom-follows-pointer',
  tier: 'tier2',
  currentBehaviour: 'Zoom centres on the canvas centre',
  expectedBehaviour: 'Zoom centres on the pointer',
  evidence: ['agent-desk:File/zoom.py'],
}

const ENTRY_TWO: CriterionEntry = {
  id: 'zoom-keeps-state',
  tier: 'tier1',
  currentBehaviour: 'Zoom resets the viewport state',
  expectedBehaviour: 'Zoom keeps the viewport state',
  evidence: ['agent-desk:File/zoom.py'],
}

function item(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
    ...fields,
  }
}

/** Approved criteria, so the queue gate passes for the seeded item. */
function approvedCriteria() {
  return {
    revision: 1,
    entries: [ENTRY_ONE],
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function seed(workspace: Workspace): void {
  savePortItem(workspace.registryDir, item({ id: 'F-001' }))
  savePortItem(
    workspace.registryDir,
    item({ id: 'F-002', criteria: approvedCriteria(), tickets: [{ number: 93, kind: 'issue' }] }),
  )
}

describe('the criteria client methods (real in-process handler)', () => {
  let fixture: ConsoleFixture

  afterAll(() => {
    fixture?.cleanup()
  })

  it('reads, drafts, waives, converts and approves criteria end to end', async () => {
    fixture = await bootConsole({ afterBuild: seed })
    const { api } = fixture

    const absent = await api.criteria('F-001')
    expect(absent.itemId).toBe('F-001')
    expect(absent.criteria).toBeNull()
    expect(absent.gate.present).toBe(false)
    expect(absent.gate.passes).toBe(false)

    const drafted = await api.saveCriteriaDraft('F-001', {
      expectedRevision: 0,
      entries: [ENTRY_ONE],
      advisorNotes: [
        { id: 'note-waive', text: 'Word the hint differently' },
        { id: 'note-convert', text: 'Zoom must keep the viewport state' },
      ],
    })
    expect(drafted.criteria?.revision).toBe(1)
    expect(drafted.criteria?.entries.map((entry) => entry.id)).toEqual(['zoom-follows-pointer'])
    expect(drafted.gate.pendingNotes).toEqual(['note-waive', 'note-convert'])
    expect(drafted.gate.passes).toBe(false)

    const waived = await api.waiveAdvisorNote('F-001', 'note-waive', {
      expectedRevision: 1,
      by: 'owner',
      reason: 'wording is owned by the design ticket',
    })
    expect(waived.criteria?.revision).toBe(2)
    expect(waived.criteria?.advisorNotes[0]?.disposition).toMatchObject({
      kind: 'waived',
      by: 'owner',
      reason: 'wording is owned by the design ticket',
    })
    expect(waived.gate.pendingNotes).toEqual(['note-convert'])

    const converted = await api.convertAdvisorNote('F-001', 'note-convert', {
      expectedRevision: 2,
      by: 'owner',
      newCriterion: ENTRY_TWO,
    })
    expect(converted.criteria?.revision).toBe(3)
    expect(converted.criteria?.entries.map((entry) => entry.id)).toEqual([
      'zoom-follows-pointer',
      'zoom-keeps-state',
    ])
    expect(converted.criteria?.advisorNotes[1]?.disposition).toMatchObject({
      kind: 'converted',
      criterionId: 'zoom-keeps-state',
      by: 'owner',
    })
    expect(converted.gate.passes).toBe(false)

    const approved = await api.approveCriteria('F-001', { expectedRevision: 3, by: 'owner' })
    expect(approved.criteria?.approval).toMatchObject({ revision: 3, by: 'owner' })
    expect(approved.gate.approved).toBe(true)
    expect(approved.gate.passes).toBe(true)
    expect(approved.gate.blockers).toEqual([])
  }, 60000)

  it('surfaces a server refusal when the item is unknown', async () => {
    await expect(fixture.api.criteria('F-999')).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
    })
  }, 60000)
})

describe('the queue client methods (real in-process handler)', () => {
  let fixture: ConsoleFixture

  afterAll(() => {
    fixture?.cleanup()
  })

  it('enqueues, previews, assigns, releases, reads the job sheet and removes', async () => {
    fixture = await bootConsole({ afterBuild: seed })
    const { api } = fixture

    const empty = await api.queue()
    expect(empty.entries).toEqual([])
    expect(empty.activeAssignments).toBe(0)
    expect(empty.concurrencyLimit).toBeGreaterThan(0)

    const enqueued = await api.enqueueItem('F-002')
    expect(enqueued?.itemId).toBe('F-002')
    expect(enqueued?.state).toBe('waiting')
    expect(enqueued?.ready).toBe(true)
    expect(enqueued?.position).toBe(0)
    expect(enqueued?.jobSheet.itemId).toBe('F-002')

    const sheet = await api.queueJobSheet('F-002')
    expect(sheet.itemId).toBe('F-002')
    expect(sheet.jobSheet.itemId).toBe('F-002')
    expect(sheet.jobSheet.behaviourToPreserve.map((behaviour) => behaviour.criterionId)).toEqual([
      'zoom-follows-pointer',
    ])

    // Preview with the required agent id only: the server defaults the target.
    const preview = await api.previewQueueHandOff('F-002', { agentId: 'agent-a' })
    expect(preview.itemId).toBe('F-002')
    expect(preview.agentId).toBe('agent-a')
    expect(preview.sourceAccess).toBe('pinned-read-only')
    expect(preview.jobSheet.itemId).toBe('F-002')

    // Preview creates nothing: the entry is still waiting and unassigned.
    const afterPreview = await api.queue()
    expect(afterPreview.entries[0]?.state).toBe('waiting')
    expect(afterPreview.entries[0]?.assignment).toBeUndefined()
    expect(afterPreview.activeAssignments).toBe(0)

    const assigned = await api.assignQueuedItem('F-002', {
      agentId: 'agent-a',
      targetPath: fixture.seam.target,
      concurrencyLimit: 2,
    })
    expect(assigned.entry.itemId).toBe('F-002')
    expect(assigned.entry.state).toBe('assigned')
    expect(assigned.entry.assignment?.agentId).toBe('agent-a')
    expect(assigned.handOff.agentId).toBe('agent-a')
    expect(assigned.handOff.itemId).toBe('F-002')

    const held = await api.queue()
    expect(held.activeAssignments).toBe(1)
    expect(held.entries[0]?.state).toBe('assigned')

    const released = await api.releaseQueuedItem('F-002', { by: 'owner' })
    expect(released.itemId).toBe('F-002')
    expect(released.state).toBe('waiting')
    expect(released.assignment).toBeUndefined()

    const removed = await api.removeQueuedItem('F-002')
    expect(removed).toEqual({ removed: true, itemId: 'F-002' })
    expect((await api.queue()).entries).toEqual([])
  }, 60000)
})

describe('the status vocabularies in the client types', () => {
  it('names the eight lifecycle statuses as the source vocabulary', () => {
    expect(LIFECYCLE_STATUSES).toEqual([...STATUSES])
    expect(LIFECYCLE_STATUSES).toHaveLength(8)
    expect(Object.keys(STATUS_LABELS).sort()).toEqual([...STATUSES].sort())
  })

  it('names the five board columns as a distinct derived projection', () => {
    expect(BOARD_COLUMN_IDS).toEqual([...BOARD_COLUMNS])
    expect(BOARD_COLUMN_IDS).toHaveLength(5)
    expect(CLIENT_BOARD_COLUMN_LABELS).toEqual(BOARD_COLUMN_LABELS)
    const lifecycle = new Set<string>(LIFECYCLE_STATUSES)
    expect(BOARD_COLUMN_IDS.filter((column) => lifecycle.has(column))).toEqual([])
  })
})
