import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AcceptanceCriteria, CriterionEntry } from '../../shared/contracts.ts'
import { portItemSchema } from '../../shared/contracts.ts'
import { loadPortItems } from '../registry/items.ts'
import { criteriaGate, isCriteriaGatePassed } from './gate.ts'
import {
  approveCriteria,
  attachAdvisorNotes,
  convertAdvisorNote,
  saveCriteriaDraft,
  waiveAdvisorNote,
} from './store.ts'

const dirs: string[] = []

function tempRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-criteria-'))
  dirs.push(dir)
  const itemsDir = join(dir, 'items')
  mkdirSync(itemsDir, { recursive: true })
  writeFileSync(
    join(itemsDir, 'F-012.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'F-012',
      title: 'Zoom',
      area: 'Canvas',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/zoom.py'],
      links: [],
      tickets: [],
    }),
  )
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

const entry: CriterionEntry = {
  id: 'zoom-follows-pointer',
  tier: 'tier2',
  currentBehaviour: 'Zoom centres on the canvas centre',
  expectedBehaviour: 'Zoom centres on the pointer',
  evidence: ['agent-desk:File/zoom.py', 'docs/flows/zoom.md'],
}

const entryTier0: CriterionEntry = {
  id: 'zoom-visible',
  tier: 'tier0',
  currentBehaviour: 'People can zoom the canvas',
  expectedBehaviour: 'People can zoom the canvas to the pointer',
  evidence: ['shared:Doc/mvp-walk'],
}

function criteria(fields: Partial<AcceptanceCriteria> = {}): AcceptanceCriteria {
  return {
    revision: 1,
    entries: [entry],
    advisorNotes: [],
    ...fields,
  }
}

describe('the criteria gate rule table', () => {
  it('blocks when no criteria are recorded', () => {
    const gate = criteriaGate(undefined)
    expect(gate.passes).toBe(false)
    expect(gate.present).toBe(false)
    expect(gate.blockers.join(' ')).toContain('not recorded')
  })

  it('blocks when there are no entries and when approval is missing', () => {
    const gate = criteriaGate(criteria({ entries: [] }))
    expect(gate.passes).toBe(false)
    expect(gate.blockers).toContain('no criteria entries are recorded')
    expect(gate.blockers.join(' ')).toContain('not approved')
  })

  it('blocks while an advisor note is neither converted nor waived, naming the note', () => {
    const gate = criteriaGate(
      criteria({
        advisorNotes: [{ id: 'note-1', text: 'neighbouring pan code is tangled' }],
        approval: { revision: 1, by: 'owner', at: '2026-12-13T00:00:00.000Z' },
      }),
    )
    expect(gate.passes).toBe(false)
    expect(gate.pendingNotes).toEqual(['note-1'])
    expect(gate.blockers.join(' ')).toContain('note-1')
    expect(gate.blockers.join(' ')).toContain('neither converted')
    expect(gate.blockers.join(' ')).toContain('waived')
  })

  it('blocks when a converted note names a criterion that is not in the criteria', () => {
    const gate = criteriaGate(
      criteria({
        advisorNotes: [
          {
            id: 'note-1',
            text: 'watch the pan neighbour',
            disposition: {
              kind: 'converted',
              criterionId: 'missing-check',
              by: 'owner',
              at: '2026-12-13T00:00:00.000Z',
            },
          },
        ],
        approval: { revision: 1, by: 'owner', at: '2026-12-13T00:00:00.000Z' },
      }),
    )
    expect(gate.passes).toBe(false)
    expect(gate.blockers.join(' ')).toContain('missing-check')
  })

  it('passes when every note is converted or waived and the current revision is approved', () => {
    const gate = criteriaGate(
      criteria({
        entries: [entry, entryTier0],
        advisorNotes: [
          {
            id: 'note-1',
            text: 'watch pan',
            disposition: {
              kind: 'converted',
              criterionId: 'zoom-follows-pointer',
              by: 'owner',
              at: '2026-12-13T00:00:00.000Z',
            },
          },
          {
            id: 'note-2',
            text: 'watch minimap',
            disposition: {
              kind: 'waived',
              by: 'owner',
              at: '2026-12-13T00:00:00.000Z',
              reason: 'covered by the pan check',
            },
          },
        ],
        approval: { revision: 1, by: 'owner', at: '2026-12-13T01:00:00.000Z' },
      }),
    )
    expect(gate.passes).toBe(true)
    expect(gate.blockers).toEqual([])
    expect(gate.pendingNotes).toEqual([])
  })

  it('blocks when approval is for an older revision than the current text', () => {
    const gate = criteriaGate(
      criteria({
        revision: 3,
        approval: { revision: 1, by: 'owner', at: '2026-12-13T00:00:00.000Z' },
      }),
    )
    expect(gate.passes).toBe(false)
    expect(gate.blockers.join(' ')).toContain('revision 1')
    expect(gate.blockers.join(' ')).toContain('revision 3')
  })

  it('exposes a queryable predicate on the item for later queue assignment', () => {
    expect(isCriteriaGatePassed({ criteria: criteria() } as never)).toBe(false)
    expect(
      isCriteriaGatePassed({
        criteria: criteria({
          approval: { revision: 1, by: 'owner', at: '2026-12-13T00:00:00.000Z' },
        }),
      } as never),
    ).toBe(true)
  })
})

describe('criteria stored with the item under a revision', () => {
  it('drafts current-versus-expected criteria per tier with evidence, stored on the item file', () => {
    const registry = tempRegistry()
    const saved = saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [entry, entryTier0],
      now: () => new Date('2026-12-13T00:00:00.000Z'),
    })
    expect(saved.criteria?.revision).toBe(1)
    expect(saved.criteria?.entries).toEqual([entry, entryTier0])
    expect(saved.criteria?.approval).toBeUndefined()
    const onDisk = JSON.parse(readFileSync(join(registry, 'items', 'F-012.json'), 'utf8')) as {
      criteria: AcceptanceCriteria
    }
    expect(onDisk.criteria.entries[0]?.evidence).toContain('agent-desk:File/zoom.py')
    expect(loadPortItems(registry)[0]?.criteria?.revision).toBe(1)
    expect(portItemSchema.safeParse(onDisk).success).toBe(true)
  })

  it('bumps the revision and clears approval when the draft text changes', () => {
    const registry = tempRegistry()
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [entry],
    })
    approveCriteria({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 1,
      by: 'owner',
    })
    const changed: CriterionEntry = {
      ...entry,
      expectedBehaviour: 'Zoom centres on the pointer exactly',
    }
    const saved = saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 1,
      entries: [changed],
    })
    expect(saved.criteria?.revision).toBe(2)
    expect(saved.criteria?.approval).toBeUndefined()
    expect(isCriteriaGatePassed(saved)).toBe(false)
  })

  it('rejects a stale-revision draft and keeps the newer text', () => {
    const registry = tempRegistry()
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [entry],
    })
    const before = readFileSync(join(registry, 'items', 'F-012.json'), 'utf8')
    expect(() =>
      saveCriteriaDraft({
        registryDir: registry,
        itemId: 'F-012',
        expectedRevision: 0,
        entries: [entryTier0],
      }),
    ).toThrow(/revision 1/)
    expect(readFileSync(join(registry, 'items', 'F-012.json'), 'utf8')).toBe(before)
    expect(existsSync(join(registry, 'events.jsonl'))).toBe(true)
  })
})

describe('advisor note dispositions', () => {
  it('waives a note by the owner, recorded with by and at, under a new revision', () => {
    const registry = tempRegistry()
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [entry],
      advisorNotes: [{ id: 'note-1', text: 'watch pan' }],
    })
    const saved = waiveAdvisorNote({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 1,
      noteId: 'note-1',
      by: 'owner',
      reason: 'covered elsewhere',
      now: () => new Date('2026-12-13T02:00:00.000Z'),
    })
    expect(saved.criteria?.revision).toBe(2)
    expect(saved.criteria?.advisorNotes[0]?.disposition).toEqual({
      kind: 'waived',
      by: 'owner',
      at: '2026-12-13T02:00:00.000Z',
      reason: 'covered elsewhere',
    })
  })

  it('converts a note to an existing named check, recorded with by and at', () => {
    const registry = tempRegistry()
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [entry],
      advisorNotes: [{ id: 'note-1', text: 'watch pan' }],
    })
    const saved = convertAdvisorNote({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 1,
      noteId: 'note-1',
      by: 'owner',
      criterionId: 'zoom-follows-pointer',
      now: () => new Date('2026-12-13T02:00:00.000Z'),
    })
    expect(saved.criteria?.advisorNotes[0]?.disposition).toEqual({
      kind: 'converted',
      criterionId: 'zoom-follows-pointer',
      by: 'owner',
      at: '2026-12-13T02:00:00.000Z',
    })
  })

  it('converts a note by adding a new named check criterion', () => {
    const registry = tempRegistry()
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [entry],
      advisorNotes: [{ id: 'note-1', text: 'watch pan neighbour' }],
    })
    const saved = convertAdvisorNote({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 1,
      noteId: 'note-1',
      by: 'owner',
      newCriterion: {
        id: 'pan-neighbour-check',
        tier: 'tier2',
        currentBehaviour: 'Pan works beside zoom',
        expectedBehaviour: 'Pan still works after the zoom port',
        evidence: ['agent-desk:File/pan.py'],
      },
      now: () => new Date('2026-12-13T02:00:00.000Z'),
    })
    expect(saved.criteria?.entries.map((item) => item.id)).toContain('pan-neighbour-check')
    expect(saved.criteria?.advisorNotes[0]?.disposition).toMatchObject({
      kind: 'converted',
      criterionId: 'pan-neighbour-check',
    })
  })

  it('rejects a disposition for an unknown note and writes nothing', () => {
    const registry = tempRegistry()
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [entry],
      advisorNotes: [{ id: 'note-1', text: 'watch pan' }],
    })
    const before = readFileSync(join(registry, 'items', 'F-012.json'), 'utf8')
    expect(() =>
      waiveAdvisorNote({
        registryDir: registry,
        itemId: 'F-012',
        expectedRevision: 1,
        noteId: 'nope',
        by: 'owner',
      }),
    ).toThrow(/nope/)
    expect(readFileSync(join(registry, 'items', 'F-012.json'), 'utf8')).toBe(before)
  })

  it('attaches advisor proposal notes once, under a new revision', () => {
    const registry = tempRegistry()
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [entry],
    })
    const attached = attachAdvisorNotes({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 1,
      notes: [{ id: 'note-1', text: 'watch pan', evidence: ['agent-desk:File/zoom.py'] }],
    })
    expect(attached.criteria?.revision).toBe(2)
    expect(attached.criteria?.advisorNotes).toEqual([
      { id: 'note-1', text: 'watch pan', evidence: ['agent-desk:File/zoom.py'] },
    ])
    const again = attachAdvisorNotes({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 2,
      notes: [{ id: 'note-1', text: 'watch pan', evidence: ['agent-desk:File/zoom.py'] }],
    })
    expect(again.criteria?.revision).toBe(2)
    expect(again.criteria?.advisorNotes).toHaveLength(1)
  })
})

describe('criteria approval', () => {
  it('refuses approval while a note is undisposed, naming the note, and writes nothing', () => {
    const registry = tempRegistry()
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [entry],
      advisorNotes: [{ id: 'note-1', text: 'watch pan' }],
    })
    const before = readFileSync(join(registry, 'items', 'F-012.json'), 'utf8')
    expect(() =>
      approveCriteria({ registryDir: registry, itemId: 'F-012', expectedRevision: 1, by: 'owner' }),
    ).toThrow(/note-1/)
    expect(readFileSync(join(registry, 'items', 'F-012.json'), 'utf8')).toBe(before)
  })

  it('records revision and approver on approval and then passes the gate', () => {
    const registry = tempRegistry()
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [entry],
    })
    const saved = approveCriteria({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 1,
      by: 'owner',
      now: () => new Date('2026-12-13T03:00:00.000Z'),
    })
    expect(saved.criteria?.approval).toEqual({
      revision: 1,
      by: 'owner',
      at: '2026-12-13T03:00:00.000Z',
    })
    expect(isCriteriaGatePassed(saved)).toBe(true)
    const events = readFileSync(join(registry, 'events.jsonl'), 'utf8')
    expect(events).toContain('criteria.approved')
    expect(events).toContain('F-012')
  })

  it('rejects stale-revision approval and keeps the newer text untouched', () => {
    const registry = tempRegistry()
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [entry],
    })
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-012',
      expectedRevision: 1,
      entries: [{ ...entry, expectedBehaviour: 'newer expected behaviour' }],
    })
    const before = readFileSync(join(registry, 'items', 'F-012.json'), 'utf8')
    expect(() =>
      approveCriteria({ registryDir: registry, itemId: 'F-012', expectedRevision: 1, by: 'owner' }),
    ).toThrow(/revision 2/)
    expect(readFileSync(join(registry, 'items', 'F-012.json'), 'utf8')).toBe(before)
    const onDisk = JSON.parse(before) as { criteria: AcceptanceCriteria }
    expect(onDisk.criteria.entries[0]?.expectedBehaviour).toBe('newer expected behaviour')
    expect(onDisk.criteria.approval).toBeUndefined()
  })

  it('refuses approval when no criteria exist for the item', () => {
    const registry = tempRegistry()
    expect(() =>
      approveCriteria({ registryDir: registry, itemId: 'F-012', expectedRevision: 0, by: 'owner' }),
    ).toThrow(/criteria/)
  })
})
