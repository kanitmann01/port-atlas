import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AtlasError } from '../core/errors.ts'
import { enqueueItem } from '../core/queue/store.ts'
import { savePortItem } from '../core/registry/items.ts'
import { CACHE_DIR, DB_FILE, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import {
  buildIssueBody,
  ISSUE_CREATION_DEFERRED_REASON,
  issueCreationDeferredError,
  previewIssueCreations,
  previewIssueLink,
} from './preview.ts'
import { repositoryKey } from './sync.ts'
import { TrackerStore } from './tickets.ts'

/**
 * Direct coverage of the preview core (ticket #27): the CLI seam proves
 * the process surface, and these tests prove the preview builder itself
 * against a throwaway registry and sync store. Every path here is a read:
 * the queue and sync-store bytes are asserted unchanged where they exist.
 */

const ISO = '2026-12-13T09:30:00.000Z'
const roots: string[] = []

function workspace(owner = 'acme', targetName = 'new-proj'): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-preview-'))
  roots.push(root)
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  return workspaceFrom(root, {
    schemaVersion: 1,
    repositories: [
      {
        name: 'old-proj',
        path: join(root, 'old-proj'),
        role: 'source',
        github: { owner, name: 'old-proj' },
      },
      {
        name: targetName,
        path: join(root, targetName),
        role: 'target',
        github: { owner, name: targetName },
      },
    ],
    adapters: { substrate: 'graphify' },
    runner: 'hermes',
  })
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true })
})

function item(ws: Workspace, fields: Record<string, unknown>): void {
  savePortItem(ws.registryDir, {
    schemaVersion: 1,
    parity: 'partial',
    sourceNodeIds: ['old-proj:File/zoom.py'],
    links: [],
    tickets: [],
    ...fields,
  } as never)
}

function approved(ws: Workspace, id: string): void {
  item(ws, {
    id,
    title: `Title ${id}`,
    area: 'Ask',
    evidence: ['old-proj:File/zoom.py:L3'],
    criteria: {
      revision: 1,
      entries: [
        {
          id: 'zoom-check',
          tier: 'tier2',
          currentBehaviour: 'old zoom',
          expectedBehaviour: 'new zoom',
          evidence: ['old-proj:File/zoom.py'],
        },
      ],
      advisorNotes: [
        {
          id: 'adv-converted',
          text: 'converted note',
          disposition: { kind: 'converted', criterionId: 'zoom-check', by: 'owner', at: ISO },
        },
        {
          id: 'adv-waived',
          text: 'waived note',
          disposition: { kind: 'waived', by: 'owner', at: ISO, reason: 'duplicate' },
        },
      ],
      approval: { revision: 1, by: 'owner', at: ISO },
    },
    proof: {
      behaviourChecks: [],
      tiers: [],
      exceptions: [
        {
          tier: 'tier2',
          sourceBehaviour: 'old zoom',
          targetDifference: 'new zoom instant',
          reason: 'target convention',
          approver: 'owner',
        },
        {
          tier: 'tier1',
          sourceBehaviour: 'old',
          targetDifference: 'new',
          reason: 'unapproved must not hand over',
        },
      ],
      leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 1 },
    },
  })
}

function seedTicket(ws: Workspace, body: string, number = 254): void {
  const store = new TrackerStore(join(ws.cacheDir, DB_FILE))
  try {
    store.upsertTickets(repositoryKey(ws), [
      {
        number,
        kind: 'issue',
        title: 'Existing',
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

describe('issue creation previews (ticket #27)', () => {
  it('names the deferred decision and the #76 condition in the coded refusal', () => {
    const error = issueCreationDeferredError('create target issues from the queue')
    expect(error).toBeInstanceOf(AtlasError)
    expect(error.code).toBe('ATLAS_ISSUE_CREATION_DEFERRED')
    expect(error.message).toContain('create target issues from the queue')
    expect(ISSUE_CREATION_DEFERRED_REASON).toContain('#76')
    expect(error.why).toContain('recorded successful')
    expect(error.fix).toContain('atlas issues preview')
    expect(error.preserved).toContain('nothing was created')
  })

  it('previews a queued approved item from its stored sheet, with every body section', () => {
    const ws = workspace()
    approved(ws, 'F-001')
    enqueueItem({ registryDir: ws.registryDir, itemId: 'F-001' })

    const preview = previewIssueCreations({ workspace: ws })
    expect(preview.repository).toBe('acme/new-proj')
    expect(preview.selection).toContain('queue order')
    const only = preview.items[0]
    expect(only?.ready).toBe(true)
    expect(only?.jobSheetSource).toBe('queued')
    // Only the approved exception hands over; the unapproved one does not.
    expect(only?.jobSheet.approvedExceptions).toHaveLength(1)
    expect(only?.body).toContain('converted to check zoom-check by owner')
    expect(only?.body).toContain('waived by owner')
    expect(only?.body).toContain('target convention')
    expect(only?.body).not.toContain('unapproved must not hand over')
    expect(only?.wouldRunGhArgv.slice(0, 4)).toEqual(['issue', 'create', '--repo', 'acme/new-proj'])
  })

  it('previews a named unqueued item with a generated sheet and named gate blockers', () => {
    const ws = workspace()
    item(ws, {
      id: 'F-007',
      title: 'Bare item',
      area: 'Ask',
      criteria: {
        revision: 3,
        entries: [],
        advisorNotes: [{ id: 'adv-open', text: 'still open' }],
      },
    })

    const preview = previewIssueCreations({ workspace: ws, itemIds: ['F-007'] })
    const only = preview.items[0]
    expect(only?.ready).toBe(false)
    expect(only?.jobSheetSource).toBe('generated-for-preview')
    expect(only?.gateBlockers).toEqual([
      'no criteria entries are recorded',
      'advisor note "adv-open" is neither converted to a named check nor waived by the owner',
      'criteria revision 3 is not approved by the owner',
    ])
    expect(only?.body).toContain('(no criteria entries recorded)')
    expect(only?.body).toContain('pending (no disposition recorded)')
    expect(only?.body).toContain('(none approved)')
  })

  it('previews an empty queue as an empty batch and refuses an invalid configured repository', () => {
    const ws = workspace()
    expect(previewIssueCreations({ workspace: ws }).items).toEqual([])

    const bad = workspace('bad/owner')
    expect(() => previewIssueCreations({ workspace: bad })).toThrowError(
      expect.objectContaining({ code: 'ATLAS_CONFIG_INVALID' }),
    )
  })

  it('builds a body with no source pointers and no evidence honestly', () => {
    const ws = workspace()
    item(ws, { id: 'F-008', title: 'Empty', area: 'Ask', sourceNodeIds: [] })
    const preview = previewIssueCreations({ workspace: ws, itemIds: ['F-008'] })
    const only = preview.items[0]
    expect(only?.sourcePointers).toEqual([])
    expect(only?.body).toContain('(no source pointers recorded on the job sheet)')
    expect(only?.body).toContain('(no advisor notes recorded)')
    expect(only?.gateBlockers).toEqual(['acceptance criteria are not recorded for this item'])
  })

  it('keeps buildIssueBody usable standalone for a stored sheet', () => {
    const ws = workspace()
    approved(ws, 'F-001')
    const enqueued = enqueueItem({ registryDir: ws.registryDir, itemId: 'F-001' })
    const body = buildIssueBody(
      {
        schemaVersion: 1,
        id: 'F-001',
        title: 'Title F-001',
        area: 'Ask',
        parity: 'partial',
        sourceNodeIds: [],
        links: [],
        tickets: [],
      },
      enqueued.jobSheet,
    )
    expect(body.startsWith('<!-- port-atlas: F-001 -->')).toBe(true)
  })
})

describe('issue link previews (ticket #27)', () => {
  it('previews injection, then already-marked with no would-run argv', () => {
    const ws = workspace()
    approved(ws, 'F-001')
    seedTicket(ws, 'Body without newline')

    const first = previewIssueLink({ workspace: ws, itemId: 'F-001', ticketNumber: 254 })
    expect(first.ready).toBe(true)
    expect(first.alreadyMarked).toBe(false)
    expect(first.bodyAfter).toBe('Body without newline\n<!-- port-atlas: F-001 -->\n')
    expect(first.wouldRunGhArgv[1]).toBe('repos/acme/new-proj/issues/254')

    seedTicket(ws, 'Body\n<!-- port-atlas: F-001 -->\n')
    const again = previewIssueLink({ workspace: ws, itemId: 'F-001', ticketNumber: 254 })
    expect(again.alreadyMarked).toBe(true)
    expect(again.wouldRunGhArgv).toEqual([])
    expect(again.bodyAfter).toBe('Body\n<!-- port-atlas: F-001 -->\n')
  })

  it('handles an empty synced body without inventing a leading blank line', () => {
    const ws = workspace()
    approved(ws, 'F-001')
    seedTicket(ws, '')
    const preview = previewIssueLink({ workspace: ws, itemId: 'F-001', ticketNumber: 254 })
    expect(preview.bodyAfter).toBe('<!-- port-atlas: F-001 -->\n')
  })

  it('refuses before any sync exists, and for an unknown ticket, without creating the database', () => {
    const ws = workspace()
    approved(ws, 'F-001')
    expect(existsSync(join(ws.cacheDir, DB_FILE))).toBe(false)
    expect(() =>
      previewIssueLink({ workspace: ws, itemId: 'F-001', ticketNumber: 254 }),
    ).toThrowError(expect.objectContaining({ code: 'ATLAS_TICKET_UNKNOWN' }))
    expect(existsSync(join(ws.cacheDir, DB_FILE))).toBe(false)

    seedTicket(ws, 'Body')
    expect(() =>
      previewIssueLink({ workspace: ws, itemId: 'F-001', ticketNumber: 999 }),
    ).toThrowError(expect.objectContaining({ code: 'ATLAS_TICKET_UNKNOWN' }))
    expect(() =>
      previewIssueLink({ workspace: ws, itemId: 'F-404', ticketNumber: 254 }),
    ).toThrowError(expect.objectContaining({ code: 'ATLAS_ITEM_UNKNOWN' }))
  })
})
