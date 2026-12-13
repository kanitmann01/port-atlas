import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PortItem, ProofRecord } from '../../shared/contracts.ts'
import { AtlasError } from '../errors.ts'
import { assignQueuedItem, enqueueItem } from '../queue/store.ts'
import { findPortItem, savePortItem } from '../registry/items.ts'
import {
  addChecklistEntry,
  CHECKLIST_FILE,
  confirmChecklistPaste,
  linkChecklistEntry,
  loadChecklistRecord,
  loadChecklistView,
  moveChecklistEntry,
  parseChecklistPaste,
  previewChecklistPaste,
  removeChecklistEntry,
  renameChecklistEntry,
  tickChecklistEntry,
} from './store.ts'

const dirs: string[] = []
const ISO = '2026-12-13T00:00:00.000Z'
const PROOF_EVIDENCE = 'pr-260 test output'

function tempRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-checklist-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'items'), { recursive: true })
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function criteria(revision = 1) {
  return {
    revision,
    entries: [
      {
        id: 'zoom-follows-pointer',
        tier: 'tier2' as const,
        currentBehaviour: 'Zoom centres on the canvas centre',
        expectedBehaviour: 'Zoom centres on the pointer',
        evidence: ['agent-desk:File/zoom.py'],
      },
    ],
    advisorNotes: [],
    approval: { revision, by: 'owner', at: ISO },
  }
}

function proof(): ProofRecord {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'zoom works', result: 'passed', evidence: PROOF_EVIDENCE },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
  }
}

function item(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [{ number: 260, kind: 'pr' }],
    criteria: criteria(),
    proof: proof(),
    ...fields,
  }
}

/** A registry whose F-001 job sheet is held by agent-a, with proof already returned. */
function assignedRegistry(): string {
  const registry = tempRegistry()
  savePortItem(registry, item({ id: 'F-001' }))
  enqueueItem({ registryDir: registry, itemId: 'F-001', now: () => new Date(ISO) })
  assignQueuedItem({
    registryDir: registry,
    itemId: 'F-001',
    agentId: 'agent-a',
    sourcePath: join(registry, 'source'),
    targetPath: join(registry, 'target'),
    now: () => new Date(ISO),
  })
  return registry
}

function checklistFile(registry: string): string {
  return readFileSync(join(registry, CHECKLIST_FILE), 'utf8')
}

function events(registry: string): string {
  return existsSync(join(registry, 'events.jsonl'))
    ? readFileSync(join(registry, 'events.jsonl'), 'utf8')
    : ''
}

describe('checklist entries and the editable tree', () => {
  it('adds an entry carrying item, criteria revision, derived done_when, ticket, status and rev', () => {
    const registry = assignedRegistry()
    const entry = addChecklistEntry({
      registryDir: registry,
      title: 'Zoom follows the pointer',
      itemId: 'F-001',
      ticket: { number: 260, kind: 'pr' },
    })
    expect(entry).toMatchObject({
      title: 'Zoom follows the pointer',
      itemId: 'F-001',
      ticket: { number: 260, kind: 'pr' },
      criteriaRevision: 1,
      doneWhen: 'Zoom centres on the pointer',
      status: 'open',
      rev: 1,
    })
    expect(entry.id).toBeTruthy()
    // One tracked record per entry, in the single checklist file.
    const record = loadChecklistRecord(registry)
    expect(record.entries).toHaveLength(1)
    expect(record.entries[0]?.id).toBe(entry.id)
    expect(events(registry)).toContain('checklist.added')
  })

  it('gives duplicate titles distinct stable ids', () => {
    const registry = tempRegistry()
    const first = addChecklistEntry({ registryDir: registry, title: 'Same title' })
    const second = addChecklistEntry({ registryDir: registry, title: 'Same title' })
    expect(second.id).not.toBe(first.id)
    expect(loadChecklistRecord(registry).entries.map((entry) => entry.id)).toEqual([
      first.id,
      second.id,
    ])
  })

  it('renames, nests and removes entries, refusing stale revisions and cycles', () => {
    const registry = tempRegistry()
    const parent = addChecklistEntry({ registryDir: registry, title: 'Parent work' })
    const child = addChecklistEntry({
      registryDir: registry,
      title: 'Child work',
      parentId: parent.id,
    })
    expect(child.parentId).toBe(parent.id)

    const renamed = renameChecklistEntry({
      registryDir: registry,
      entryId: child.id,
      title: 'Renamed child',
      expectedRevision: child.rev,
    })
    expect(renamed.title).toBe('Renamed child')
    expect(renamed.rev).toBe(child.rev + 1)

    // A stale rename keeps the newer title.
    expect(() =>
      renameChecklistEntry({
        registryDir: registry,
        entryId: child.id,
        title: 'Stale title',
        expectedRevision: child.rev,
      }),
    ).toThrow(/revision/)
    expect(loadChecklistRecord(registry).entries.find((e) => e.id === child.id)?.title).toBe(
      'Renamed child',
    )

    // Nesting an entry under its own child would cycle.
    expect(() =>
      moveChecklistEntry({
        registryDir: registry,
        entryId: parent.id,
        parentId: child.id,
        expectedRevision: parent.rev,
      }),
    ).toThrow(/itself|descendant|cycle/i)

    const moved = moveChecklistEntry({
      registryDir: registry,
      entryId: child.id,
      parentId: null,
      expectedRevision: renamed.rev,
    })
    expect(moved.parentId).toBeUndefined()

    // Removing a parent promotes its children to the root instead of deleting them.
    const nested = moveChecklistEntry({
      registryDir: registry,
      entryId: child.id,
      parentId: parent.id,
      expectedRevision: moved.rev,
    })
    removeChecklistEntry({
      registryDir: registry,
      entryId: parent.id,
      expectedRevision: parent.rev,
    })
    const remaining = loadChecklistRecord(registry).entries
    expect(remaining.map((entry) => entry.id)).toEqual([child.id])
    expect(remaining[0]?.parentId).toBeUndefined()
    expect(nested.rev).toBeGreaterThan(0)
  })

  it('links and unlinks an entry, refreshing criteria revision and done_when from the item', () => {
    const registry = assignedRegistry()
    const entry = addChecklistEntry({ registryDir: registry, title: 'Linked later' })
    expect(entry.doneWhen).toBe('')
    const linked = linkChecklistEntry({
      registryDir: registry,
      entryId: entry.id,
      itemId: 'F-001',
      ticket: { number: 260, kind: 'pr' },
      expectedRevision: entry.rev,
    })
    expect(linked).toMatchObject({
      itemId: 'F-001',
      criteriaRevision: 1,
      doneWhen: 'Zoom centres on the pointer',
    })
    const unlinked = linkChecklistEntry({
      registryDir: registry,
      entryId: entry.id,
      itemId: null,
      ticket: null,
      expectedRevision: linked.rev,
    })
    expect(unlinked.itemId).toBeUndefined()
    expect(unlinked.criteriaRevision).toBe(0)
    expect(unlinked.doneWhen).toBe('')
  })

  it('refuses unknown entries, parents and items by name', () => {
    const registry = tempRegistry()
    expect(() =>
      renameChecklistEntry({
        registryDir: registry,
        entryId: 'no-such-entry',
        title: 'x',
        expectedRevision: 1,
      }),
    ).toThrow(/no-such-entry/)
    expect(() =>
      addChecklistEntry({ registryDir: registry, title: 'Orphan', parentId: 'missing-parent' }),
    ).toThrow(/missing-parent/)
    expect(() =>
      addChecklistEntry({ registryDir: registry, title: 'Bad link', itemId: 'F-999' }),
    ).toThrow(/F-999/)
  })
})

describe('ticking on proof', () => {
  function linkedEntry(registry: string) {
    return addChecklistEntry({
      registryDir: registry,
      title: 'Zoom follows the pointer',
      itemId: 'F-001',
      ticket: { number: 260, kind: 'pr' },
    })
  }

  it('ticks with the holder, a proof reference from the proof record, and both revisions', () => {
    const registry = assignedRegistry()
    const entry = linkedEntry(registry)
    const itemBefore = readFileSync(join(registry, 'items', 'F-001.json'), 'utf8')
    const ticked = tickChecklistEntry({
      registryDir: registry,
      entryId: entry.id,
      by: 'agent-a',
      proofRef: PROOF_EVIDENCE,
      expectedRevision: entry.rev,
      expectedCriteriaRevision: 1,
    })
    expect(ticked).toMatchObject({ status: 'done', proofRef: PROOF_EVIDENCE, rev: entry.rev + 1 })
    // A tick never rewrites the item: no owner approval field can be set by ticking.
    expect(readFileSync(join(registry, 'items', 'F-001.json'), 'utf8')).toBe(itemBefore)
    expect(findPortItem(registry, 'F-001')?.proof?.ownerConfirmation).toBeUndefined()
    expect(events(registry)).toContain('checklist.ticked')
    expect(events(registry)).toContain('agent-a')
    // A second tick at the new revision is refused: the entry is already done.
    expect(() =>
      tickChecklistEntry({
        registryDir: registry,
        entryId: entry.id,
        by: 'agent-a',
        proofRef: PROOF_EVIDENCE,
        expectedRevision: ticked.rev,
        expectedCriteriaRevision: 1,
      }),
    ).toThrow(/already done/)
  })

  it('refuses a stale entry revision, writes nothing, and keeps the newer value', () => {
    const registry = assignedRegistry()
    const entry = linkedEntry(registry)
    renameChecklistEntry({
      registryDir: registry,
      entryId: entry.id,
      title: 'Newer title',
      expectedRevision: entry.rev,
    })
    const before = checklistFile(registry)
    let caught: unknown
    try {
      tickChecklistEntry({
        registryDir: registry,
        entryId: entry.id,
        by: 'agent-a',
        proofRef: PROOF_EVIDENCE,
        expectedRevision: entry.rev,
        expectedCriteriaRevision: 1,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AtlasError)
    expect((caught as AtlasError).code).toBe('ATLAS_CHECKLIST_STALE_REVISION')
    expect((caught as AtlasError).message).toMatch(/revision 2/)
    expect(checklistFile(registry)).toBe(before)
    expect(loadChecklistRecord(registry).entries[0]?.title).toBe('Newer title')
    expect(loadChecklistRecord(registry).entries[0]?.status).toBe('open')
  })

  it('refuses a stale criteria revision even at the current entry revision', () => {
    const registry = assignedRegistry()
    const entry = linkedEntry(registry)
    const before = checklistFile(registry)
    expect(() =>
      tickChecklistEntry({
        registryDir: registry,
        entryId: entry.id,
        by: 'agent-a',
        proofRef: PROOF_EVIDENCE,
        expectedRevision: entry.rev,
        expectedCriteriaRevision: 99,
      }),
    ).toThrow(/criteria.*revision 1/i)
    expect(checklistFile(registry)).toBe(before)
  })

  it('refuses ticking without proof, and with a proof reference the proof record does not carry', () => {
    const registry = assignedRegistry()
    const entry = linkedEntry(registry)
    const before = checklistFile(registry)
    expect(() =>
      tickChecklistEntry({
        registryDir: registry,
        entryId: entry.id,
        by: 'agent-a',
        proofRef: '  ',
        expectedRevision: entry.rev,
        expectedCriteriaRevision: 1,
      }),
    ).toThrow(/proof/i)
    expect(() =>
      tickChecklistEntry({
        registryDir: registry,
        entryId: entry.id,
        by: 'agent-a',
        proofRef: 'a note I made up',
        expectedRevision: entry.rev,
        expectedCriteriaRevision: 1,
      }),
    ).toThrow(/proof record/)
    expect(checklistFile(registry)).toBe(before)
    expect(loadChecklistRecord(registry).entries[0]?.status).toBe('open')
  })

  it('refuses a tick from a non-holder and from nobody holding the job sheet', () => {
    const registry = assignedRegistry()
    const entry = linkedEntry(registry)
    const before = checklistFile(registry)
    expect(() =>
      tickChecklistEntry({
        registryDir: registry,
        entryId: entry.id,
        by: 'agent-b',
        proofRef: PROOF_EVIDENCE,
        expectedRevision: entry.rev,
        expectedCriteriaRevision: 1,
      }),
    ).toThrow(/agent-b|holder|agent-a/)
    expect(checklistFile(registry)).toBe(before)

    const unassigned = tempRegistry()
    savePortItem(unassigned, item({ id: 'F-001' }))
    const free = addChecklistEntry({
      registryDir: unassigned,
      title: 'Zoom follows the pointer',
      itemId: 'F-001',
    })
    expect(() =>
      tickChecklistEntry({
        registryDir: unassigned,
        entryId: free.id,
        by: 'agent-a',
        proofRef: PROOF_EVIDENCE,
        expectedRevision: free.rev,
        expectedCriteriaRevision: 1,
      }),
    ).toThrow(/not assigned|holder/)
    expect(loadChecklistRecord(unassigned).entries[0]?.status).toBe('open')
  })

  it('refuses an item-linked tick when the item has no proof record yet', () => {
    const registry = tempRegistry()
    savePortItem(registry, item({ id: 'F-001', proof: undefined }))
    enqueueItem({ registryDir: registry, itemId: 'F-001', now: () => new Date(ISO) })
    assignQueuedItem({
      registryDir: registry,
      itemId: 'F-001',
      agentId: 'agent-a',
      sourcePath: join(registry, 'source'),
      targetPath: join(registry, 'target'),
      now: () => new Date(ISO),
    })
    const entry = addChecklistEntry({
      registryDir: registry,
      title: 'Zoom follows the pointer',
      itemId: 'F-001',
    })
    expect(() =>
      tickChecklistEntry({
        registryDir: registry,
        entryId: entry.id,
        by: 'agent-a',
        proofRef: PROOF_EVIDENCE,
        expectedRevision: entry.rev,
        expectedCriteriaRevision: 1,
      }),
    ).toThrow(/no proof record/)
  })

  it('refuses to tick an unlinked entry, writing nothing', () => {
    const registry = tempRegistry()
    const entry = addChecklistEntry({ registryDir: registry, title: 'Manual requirement' })
    expect(() =>
      tickChecklistEntry({
        registryDir: registry,
        entryId: entry.id,
        by: 'owner',
        proofRef: 'manual scenario record 7',
        expectedRevision: entry.rev,
        expectedCriteriaRevision: 0,
      }),
    ).toThrow(/link|Link/)
    expect(loadChecklistRecord(registry).entries[0]?.status).toBe('open')
  })
})

describe('pasting a list of lines (preview, then confirm)', () => {
  const pasteText = [
    '- Alpha requirement',
    '',
    '  2. Beta requirement',
    '* Gamma requirement',
    '- [x] Delta checked box',
    'Alpha requirement',
    '   ',
  ].join('\n')

  it('parses one title per non-empty line, stripping bullets, numbers and checkboxes', () => {
    expect(parseChecklistPaste(pasteText)).toEqual([
      'Alpha requirement',
      'Beta requirement',
      'Gamma requirement',
      'Delta checked box',
      'Alpha requirement',
    ])
    expect(parseChecklistPaste(' \n\n\t\n')).toEqual([])
    expect(parseChecklistPaste('1) Numbered with paren')).toEqual(['Numbered with paren'])
    expect(parseChecklistPaste('[ ] Checked list style')).toEqual(['Checked list style'])
  })

  it('previews stable ids without writing the record or the event log', () => {
    const registry = tempRegistry()
    addChecklistEntry({ registryDir: registry, title: 'Alpha requirement' })
    const before = checklistFile(registry)
    const beforeEvents = events(registry)
    const preview = previewChecklistPaste({ registryDir: registry, text: pasteText })
    expect(preview.entries.map((entry) => entry.title)).toEqual([
      'Alpha requirement',
      'Beta requirement',
      'Gamma requirement',
      'Delta checked box',
      'Alpha requirement',
    ])
    // The existing entry owns alpha-requirement; duplicates suffix in order.
    expect(preview.entries.map((entry) => entry.id)).toEqual([
      'alpha-requirement-2',
      'beta-requirement',
      'gamma-requirement',
      'delta-checked-box',
      'alpha-requirement-3',
    ])
    expect(preview.checklistRevision).toBeTruthy()
    expect(checklistFile(registry)).toBe(before)
    expect(events(registry)).toBe(beforeEvents)
    expect(loadChecklistRecord(registry).entries).toHaveLength(1)
  })

  it('confirms the preview under its ids, starting every entry open with no proof', () => {
    const registry = tempRegistry()
    const preview = previewChecklistPaste({ registryDir: registry, text: pasteText })
    const created = confirmChecklistPaste({
      registryDir: registry,
      entries: preview.entries,
      expectedChecklistRevision: preview.checklistRevision,
    })
    expect(created.map((entry) => entry.id)).toEqual(preview.entries.map((entry) => entry.id))
    expect(created.every((entry) => entry.status === 'open')).toBe(true)
    expect(created.every((entry) => entry.proofRef === undefined)).toBe(true)
    expect(created.every((entry) => entry.parentId === undefined)).toBe(true)
    expect(loadChecklistRecord(registry).entries.map((entry) => entry.id)).toEqual(
      preview.entries.map((entry) => entry.id),
    )
    expect(events(registry).match(/checklist\.added/g)).toHaveLength(5)
  })

  it('refuses a stale confirm, writing nothing', () => {
    const registry = tempRegistry()
    const preview = previewChecklistPaste({ registryDir: registry, text: 'One line\nTwo line' })
    addChecklistEntry({ registryDir: registry, title: 'Someone else added this' })
    const before = checklistFile(registry)
    let caught: unknown
    try {
      confirmChecklistPaste({
        registryDir: registry,
        entries: preview.entries,
        expectedChecklistRevision: preview.checklistRevision,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AtlasError)
    expect((caught as AtlasError).code).toBe('ATLAS_CHECKLIST_STALE_REVISION')
    expect(checklistFile(registry)).toBe(before)
    expect(loadChecklistRecord(registry).entries.map((entry) => entry.title)).toEqual([
      'Someone else added this',
    ])
  })

  it('refuses a confirm whose entries no longer match the preview, writing nothing', () => {
    const registry = tempRegistry()
    const preview = previewChecklistPaste({ registryDir: registry, text: 'One line' })
    expect(() =>
      confirmChecklistPaste({
        registryDir: registry,
        entries: [{ id: 'one-line-2', title: 'One line' }],
        expectedChecklistRevision: preview.checklistRevision,
      }),
    ).toThrow(/do not match the paste preview/)
    expect(loadChecklistRecord(registry).entries).toEqual([])
  })

  it('treats confirming an empty preview as a no-op', () => {
    const registry = tempRegistry()
    const preview = previewChecklistPaste({ registryDir: registry, text: ' \n\n' })
    expect(preview.entries).toEqual([])
    expect(
      confirmChecklistPaste({
        registryDir: registry,
        entries: preview.entries,
        expectedChecklistRevision: preview.checklistRevision,
      }),
    ).toEqual([])
    expect(existsSync(join(registry, CHECKLIST_FILE))).toBe(false)
  })
})

describe('the checklist view', () => {
  it('flattens the tree in depth-first order with holder, proof refs and progress', () => {
    const registry = assignedRegistry()
    const parent = addChecklistEntry({
      registryDir: registry,
      title: 'Parent work',
      itemId: 'F-001',
    })
    const child = addChecklistEntry({
      registryDir: registry,
      title: 'Child work',
      parentId: parent.id,
      itemId: 'F-001',
    })
    tickChecklistEntry({
      registryDir: registry,
      entryId: child.id,
      by: 'agent-a',
      proofRef: PROOF_EVIDENCE,
      expectedRevision: child.rev,
      expectedCriteriaRevision: 1,
    })
    const view = loadChecklistView(registry)
    expect(view.entries.map((entry) => entry.id)).toEqual([parent.id, child.id])
    expect(view.entries[1]?.depth).toBe(1)
    expect(view.entries[0]?.assignee).toBe('agent-a')
    expect(view.entries[0]?.proofRefs).toContain(PROOF_EVIDENCE)
    expect(view.entries[0]?.currentCriteriaRevision).toBe(1)
    expect(view.progress).toEqual({ done: 1, total: 2 })
  })

  it('treats a missing checklist file as an empty checklist, not an error', () => {
    const registry = tempRegistry()
    expect(loadChecklistRecord(registry)).toEqual({ schemaVersion: 1, entries: [] })
    expect(loadChecklistView(registry).progress).toEqual({ done: 0, total: 0 })
  })
})
