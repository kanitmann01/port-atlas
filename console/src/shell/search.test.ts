import { describe, expect, it } from 'vitest'
import type { BoardCard, GraphNode, Job } from '../api/types.ts'
import { PALETTE_SAFEGUARD_NOTE, paletteRecordActions } from './palette-actions.ts'
import type { FocusRecord } from './screen-props.ts'
import { itemMatches, nodeResultDetail, nodeSearchGroups, runMatches } from './search.ts'

function card(overrides: Partial<BoardCard> = {}): BoardCard {
  return {
    itemId: 'F-021',
    title: 'Desk health signal',
    area: 'Ask',
    parity: 'partial',
    status: 'unassessed',
    statusReason: '',
    column: 'waiting',
    columnReason: '',
    blockers: [],
    proofBlockers: [],
    gateBlockers: [],
    queueBlockers: [],
    queueState: 'not-queued',
    position: 0,
    assignee: null,
    assignedAt: null,
    hasProof: false,
    sourceNodeIds: [],
    tierPointers: [],
    evidence: [],
    tiers: [],
    behaviourChecks: [],
    exceptions: [],
    exceptionCount: 0,
    unapprovedExceptionCount: 0,
    leanness: null,
    ownerConfirmation: null,
    tickets: [],
    who: null,
    parentId: null,
    decisionRefs: [],
    legacyOverride: null,
    linkProvenances: [],
    criteriaRevision: null,
    advisorPendingCount: 0,
    advisorConvertedCount: 0,
    advisorWaivedCount: 0,
    ...overrides,
  }
}

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    name: 'Desk sweep',
    type: 'build',
    state: 'succeeded',
    startedBy: 'command',
    done: 1,
    total: 1,
    phase: null,
    runner: null,
    model: null,
    task: null,
    parentJobId: null,
    runId: null,
    createdAt: '2026-12-13T00:00:00.000Z',
    startedAt: '2026-12-13T00:00:00.000Z',
    endedAt: '2026-12-13T00:00:00.000Z',
    error: null,
    preserved: null,
    slices: [],
    failedSlices: [],
    ...overrides,
  }
}

function node(overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id: 'agent-desk:Capability/desk',
    repo: 'agent-desk',
    kind: 'Capability',
    label: 'Desk health',
    props: { tier2Kind: 'function' },
    provenance: 'parsed',
    extractor: 'fixture',
    tiers: ['tier0'],
    ...overrides,
  }
}

describe('the / search matchers and grouping (ticket 21)', () => {
  it('matches items on id, title and area, case-insensitively', () => {
    expect(itemMatches(card(), 'desk')).toBe(true)
    expect(itemMatches(card(), 'F-021')).toBe(true)
    expect(itemMatches(card(), 'ask')).toBe(true)
    expect(itemMatches(card(), 'zoom')).toBe(false)
  })

  it('matches runs on name, type, state and starter', () => {
    expect(runMatches(job(), 'DESK')).toBe(true)
    expect(runMatches(job(), 'succeeded')).toBe(true)
    expect(runMatches(job(), 'swarm')).toBe(false)
  })

  it('carries tier and old-to-new traceability on a graph-node result', () => {
    const detail = nodeResultDetail(
      node({
        tiers: ['tier2'],
        linkedItems: [{ id: 'F-021', status: 'inport' }],
        ancestorCapability: { id: 'agent-desk:Capability/desk', label: 'Desk health' },
        capability: {
          screens: 1,
          actions: 2,
          files: 3,
          counterpart: { id: 'nexuus-bot:Capability/desk', label: 'Desk health (target)' },
        },
      }),
    )
    expect(detail).toContain('Tier 2 function')
    expect(detail).toContain('Linked item F-021 (inport)')
    expect(detail).toContain('Ports to Desk health (target)')
    expect(detail).toContain('Under capability Desk health')
  })

  it('groups graph nodes by kind with a display cap and true totals', () => {
    const rows = Array.from({ length: 10 }, (_, index) =>
      node({ id: `agent-desk:File/f${index}.ts`, kind: 'File', label: `f${index}.ts`, tiers: [] }),
    )
    const groups = nodeSearchGroups(rows, 3)
    expect(groups).toHaveLength(1)
    expect(groups[0]?.label).toBe('Graph nodes: File')
    expect(groups[0]?.total).toBe(10)
    expect(groups[0]?.results).toHaveLength(3)
  })
})

describe('the palette actions on the focused record (ticket 21 safeguard)', () => {
  const record: FocusRecord = {
    kind: 'item',
    id: 'F-021',
    label: 'F-021',
    destination: 'items',
  }

  it('offers only open, peek, go-to and copy-link, each with its shortcut where one exists', () => {
    const actions = paletteRecordActions(record)
    expect(actions.map((action) => action.kind)).toEqual(['open', 'peek', 'goto', 'copy-link'])
    expect(actions.map((action) => action.shortcut)).toEqual(['Enter', 'Space', 'g i', null])
  })

  it('never offers a status, done, approval or gate write', () => {
    const labels = paletteRecordActions(record).map((action) => action.label)
    for (const label of labels) {
      expect(label).not.toMatch(/done|status|approve|confirm|complete|gate|exception/i)
    }
    // The safeguard itself is stated where the owner reads the actions.
    expect(PALETTE_SAFEGUARD_NOTE).toMatch(/never set a status/)
  })
})
