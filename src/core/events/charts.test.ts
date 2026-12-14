import { describe, expect, it } from 'vitest'
import { buildScopeBurnCharts, leafItemIds, MAX_CHART_POINTS } from './charts.ts'
import type { EventRecord } from './log.ts'

const at = (day: number): string => `2026-12-${String(day).padStart(2, '0')}T00:00:00.000Z`

function event(
  fields: Partial<EventRecord> & { kind: string; subjectId: string; time: string },
): EventRecord {
  return { actor: 'owner', ...fields }
}

function log(): EventRecord[] {
  return [
    event({ kind: 'queue.enqueued', subjectId: 'F-001', time: at(1) }),
    event({ kind: 'queue.assigned', subjectId: 'F-001', time: at(2), actor: 'agent-a' }),
    event({ kind: 'queue.enqueued', subjectId: 'F-002', time: at(3) }),
    // A failed return blocks; checklist ticks and review decisions never do proof work.
    event({
      kind: 'board.returned',
      subjectId: 'F-001',
      time: at(4),
      actor: 'agent-a',
      after: { failedChecks: ['zoom works'], exceptions: 0 },
    }),
    event({ kind: 'checklist.ticked', subjectId: 'check-1', time: at(5) }),
    event({ kind: 'review.accepted', subjectId: 'run-1/P-001', time: at(5) }),
    event({ kind: 'criteria.approved', subjectId: 'F-002', time: at(6) }),
    // A clean return with one unapproved exception blocks, then approvals clear it.
    event({
      kind: 'board.returned',
      subjectId: 'F-002',
      time: at(7),
      actor: 'agent-b',
      after: { failedChecks: [], exceptions: 1 },
    }),
    event({
      kind: 'board.exceptionApproved',
      subjectId: 'F-002',
      time: at(8),
      after: { targetDifference: 'new wording' },
    }),
    event({ kind: 'board.doneConfirmed', subjectId: 'F-002', time: at(9), after: { by: 'owner' } }),
    // A parent item never counts, even when confirmed.
    event({ kind: 'queue.enqueued', subjectId: 'F-PARENT', time: at(10) }),
    event({ kind: 'board.doneConfirmed', subjectId: 'F-PARENT', time: at(11) }),
    // Skipped items leave the board count.
    event({ kind: 'queue.enqueued', subjectId: 'F-003', time: at(12) }),
    event({ kind: 'item.skipped', subjectId: 'F-003', time: at(13) }),
    // Burn: finished total wins over calls; a call-only run sums its calls.
    event({ kind: 'run.started', subjectId: 'run-1', time: at(1) }),
    event({
      kind: 'swarm.call',
      subjectId: 'slice-a',
      time: at(2),
      after: { runId: 'run-1' },
      tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 15 },
    }),
    event({
      kind: 'run.finished',
      subjectId: 'run-1',
      time: at(3),
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 42 },
    }),
    event({
      kind: 'swarm.call',
      subjectId: 'slice-b',
      time: at(4),
      after: { runId: 'run-2' },
      tokens: { input: 7, output: 3, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }),
    event({ kind: 'run.started', subjectId: 'run-3', time: at(5) }),
  ]
}

describe('scope and burn charts from a fixed log', () => {
  const charts = buildScopeBurnCharts(log(), ['F-001', 'F-002', 'F-003'])

  it('replays board states in log order to fixed points', () => {
    expect(charts.scope.points).toEqual([
      {
        at: at(1),
        waiting: 1,
        'in-progress': 0,
        'being-checked': 0,
        blocked: 0,
        done: 0,
        total: 1,
      },
      {
        at: at(2),
        waiting: 0,
        'in-progress': 1,
        'being-checked': 0,
        blocked: 0,
        done: 0,
        total: 1,
      },
      {
        at: at(3),
        waiting: 1,
        'in-progress': 1,
        'being-checked': 0,
        blocked: 0,
        done: 0,
        total: 2,
      },
      {
        at: at(4),
        waiting: 1,
        'in-progress': 0,
        'being-checked': 0,
        blocked: 1,
        done: 0,
        total: 2,
      },
      {
        at: at(7),
        waiting: 0,
        'in-progress': 0,
        'being-checked': 0,
        blocked: 2,
        done: 0,
        total: 2,
      },
      {
        at: at(8),
        waiting: 0,
        'in-progress': 0,
        'being-checked': 1,
        blocked: 1,
        done: 0,
        total: 2,
      },
      {
        at: at(9),
        waiting: 0,
        'in-progress': 0,
        'being-checked': 0,
        blocked: 1,
        done: 1,
        total: 2,
      },
      {
        at: at(12),
        waiting: 1,
        'in-progress': 0,
        'being-checked': 0,
        blocked: 1,
        done: 1,
        total: 3,
      },
      {
        at: at(13),
        waiting: 0,
        'in-progress': 0,
        'being-checked': 0,
        blocked: 1,
        done: 1,
        total: 2,
      },
    ])
    expect(charts.asOf).toBe(at(13))
    expect(charts.leafTotal).toBe(3)
    expect(charts.scope.total).toBe(9)
    expect(charts.scope.truncated).toBe(false)
  })

  it('counts done only from the owner confirmation event, never from linked, planned or checked work', () => {
    const onlyLinkedAndChecked = buildScopeBurnCharts(
      [
        event({ kind: 'criteria.approved', subjectId: 'F-001', time: at(1) }),
        event({ kind: 'checklist.ticked', subjectId: 'F-001', time: at(2) }),
        event({ kind: 'review.accepted', subjectId: 'F-001', time: at(3) }),
      ],
      ['F-001'],
    )
    expect(onlyLinkedAndChecked.scope.points).toEqual([
      {
        at: at(1),
        waiting: 1,
        'in-progress': 0,
        'being-checked': 0,
        blocked: 0,
        done: 0,
        total: 1,
      },
    ])
  })

  it('gives no points for an empty log', () => {
    const empty = buildScopeBurnCharts([], ['F-001'])
    expect(empty).toEqual({
      asOf: null,
      scope: { points: [], total: 0, truncated: false },
      burn: { points: [], total: 0, truncated: false },
      leafTotal: 1,
    })
  })

  it('builds burn from finished totals, then call sums, skipping tokenless runs', () => {
    expect(charts.burn.points).toEqual([
      { at: at(3), runId: 'run-1', tokens: 42 },
      { at: at(4), runId: 'run-2', tokens: 10 },
    ])
    expect(charts.burn.total).toBe(2)
  })

  it('builds burn points from porting.finished spend, skipping tokenless legacy events', () => {
    const usage = { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 15 }
    const ported = buildScopeBurnCharts(
      [
        event({ kind: 'queue.enqueued', subjectId: 'F-001', time: at(1) }),
        // Swarm behaviour is unchanged beside the porting points.
        event({
          kind: 'run.finished',
          subjectId: 'run-swarm',
          time: at(2),
          tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 42 },
        }),
        // The current porting shape: run id and token total in the payload,
        // the full usage on the event tokens field (ticket #163).
        event({
          kind: 'porting.finished',
          subjectId: 'F-001',
          time: at(3),
          actor: 'agent-a',
          after: {
            runId: 'run-port-1',
            runner: 'claude',
            model: 'test-model',
            tokens: 15,
            outcome: 'succeeded',
          },
          tokens: usage,
        }),
        // A payload-only total (no event tokens field) still counts.
        event({
          kind: 'porting.finished',
          subjectId: 'F-001',
          time: at(4),
          actor: 'agent-a',
          after: { runId: 'run-port-2', runner: 'codex', tokens: 7, outcome: 'failed' },
        }),
        // Legacy tokenless porting events contribute no point, never fabricated.
        event({
          kind: 'porting.finished',
          subjectId: 'F-001',
          time: at(5),
          actor: 'agent-a',
          after: { runId: 'run-port-legacy', runner: 'claude', outcome: 'succeeded' },
        }),
        event({
          kind: 'porting.finished',
          subjectId: 'F-001',
          time: at(6),
          actor: 'agent-a',
          after: { runId: 'run-port-zero', runner: 'claude', tokens: 0, outcome: 'failed' },
          tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        }),
      ],
      ['F-001'],
    )
    expect(ported.burn.points).toEqual([
      { at: at(2), runId: 'run-swarm', tokens: 42 },
      { at: at(3), runId: 'run-port-1', tokens: 15 },
      { at: at(4), runId: 'run-port-2', tokens: 7 },
    ])
    expect(ported.burn.total).toBe(3)
  })

  it('caps points deterministically, keeping the first and last', () => {
    const many: EventRecord[] = Array.from({ length: MAX_CHART_POINTS + 50 }, (_, index) =>
      event({
        kind: 'queue.enqueued',
        subjectId: `F-${index}`,
        time: `2026-12-${String(1 + Math.floor(index / 24)).padStart(2, '0')}T${String(index % 24).padStart(2, '0')}:00:00.000Z`,
      }),
    )
    const leaf = many.map((entry) => entry.subjectId)
    const capped = buildScopeBurnCharts(many, leaf)
    expect(capped.scope.points).toHaveLength(MAX_CHART_POINTS)
    expect(capped.scope.total).toBe(MAX_CHART_POINTS + 50)
    expect(capped.scope.truncated).toBe(true)
    expect(capped.scope.points[0]?.at).toBe(many[0]?.time)
    expect(capped.scope.points.at(-1)?.at).toBe(many.at(-1)?.time)
    // The same log gives the same capped points again.
    expect(buildScopeBurnCharts(many, leaf)).toEqual(capped)
  })

  it('finds leaf items as those no other item parents', () => {
    expect(
      leafItemIds([
        { id: 'F-001' },
        { id: 'F-002', parentId: 'F-001' },
        { id: 'F-003', parentId: 'F-001' },
      ]),
    ).toEqual(['F-002', 'F-003'])
  })
})
