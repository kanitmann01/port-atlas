import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { reviewQueue } from './decide.ts'
import { reviewWorkspace, writeProposalFixture } from './fixture.test-utils.ts'
import { getProposal } from './queue.ts'

const RUN_A = 'run-20261211T100000Z-aaaa'
const RUN_B = 'run-20261211T103000Z-bbbb'

/**
 * Four proposals in two runs, with run A's feature proposal created last of
 * all: the queue must still finish run A before it starts run B.
 */
function fourProposals(cacheDir: string): void {
  writeProposalFixture(cacheDir, {
    runId: RUN_A,
    id: 'P-001',
    kind: 'feature',
    createdAt: '2026-12-11T10:59:00.000Z',
    title: 'Ask panel',
    confidence: 0.8,
  })
  writeProposalFixture(cacheDir, {
    runId: RUN_A,
    id: 'P-002',
    kind: 'ontology',
    createdAt: '2026-12-11T10:00:00.000Z',
  })
  writeProposalFixture(cacheDir, {
    runId: RUN_B,
    id: 'P-001',
    kind: 'ontology',
    createdAt: '2026-12-11T10:30:00.000Z',
  })
  writeProposalFixture(cacheDir, {
    runId: RUN_B,
    id: 'P-003',
    kind: 'ports_to',
    createdAt: '2026-12-11T10:40:00.000Z',
    title: 'Ask panel ports to the IPC channel',
    confidence: 0.6,
  })
}

function caught(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw')
}

describe('the review queue', () => {
  it('orders by oldest run, then kind, then id, and counts what remains by kind', () => {
    const workspace = reviewWorkspace()
    fourProposals(workspace.cacheDir)

    const queue = reviewQueue({
      cacheDir: workspace.cacheDir,
      registryDir: workspace.registryDir,
      eventLog: workspace.eventLog,
    })

    // Run A (10:00) first though its feature proposal was written at 10:59.
    expect(queue.items.map((item) => item.key)).toEqual([
      `${RUN_A}/P-002`,
      `${RUN_A}/P-001`,
      `${RUN_B}/P-001`,
      `${RUN_B}/P-003`,
    ])
    expect(queue.total).toBe(4)
    expect(queue.remaining).toEqual({
      ontology: 2,
      feature: 1,
      ports_to: 1,
      tracked_by: 0,
      flow: 0,
      advisor: 0,
      criteria: 0,
    })
    expect(queue.next?.key).toBe(`${RUN_A}/P-002`)
  })

  it('reads one run as empty when no proposals were written', () => {
    const workspace = reviewWorkspace()
    const queue = reviewQueue({
      cacheDir: workspace.cacheDir,
      registryDir: workspace.registryDir,
      eventLog: workspace.eventLog,
    })
    expect(queue).toEqual({
      items: [],
      next: null,
      total: 0,
      remaining: {
        ontology: 0,
        feature: 0,
        ports_to: 0,
        tracked_by: 0,
        flow: 0,
        advisor: 0,
        criteria: 0,
      },
      incomplete: [],
    })
  })

  it('never shows a rejected or snoozed proposal again, even when its file says pending', () => {
    const workspace = reviewWorkspace()
    fourProposals(workspace.cacheDir)
    const time = '2026-12-11T12:00:00.000Z'
    workspace.eventLog.append({
      kind: 'review.rejected',
      subjectId: `${RUN_A}/P-001`,
      actor: 'owner',
      time,
      before: { decision: 'pending' },
      after: { decision: 'rejected', decidedAt: time, decidedBy: 'owner' },
    })
    workspace.eventLog.append({
      kind: 'review.snoozed',
      subjectId: `${RUN_B}/P-001`,
      actor: 'owner',
      time,
      before: { decision: 'pending' },
      after: { decision: 'snoozed', decidedAt: time, decidedBy: 'owner' },
    })

    const queue = reviewQueue({
      cacheDir: workspace.cacheDir,
      registryDir: workspace.registryDir,
      eventLog: workspace.eventLog,
    })

    expect(queue.items.map((item) => item.key)).toEqual([`${RUN_A}/P-002`, `${RUN_B}/P-003`])
    expect(queue.remaining).toEqual({
      ontology: 1,
      feature: 0,
      ports_to: 1,
      tracked_by: 0,
      flow: 0,
      advisor: 0,
      criteria: 0,
    })
  })

  it('reads the decision from the log, not from a hand-edited proposal file', () => {
    const workspace = reviewWorkspace()
    writeProposalFixture(workspace.cacheDir, {
      runId: RUN_A,
      id: 'P-001',
      kind: 'feature',
      createdAt: '2026-12-11T10:00:00.000Z',
      decision: 'pending',
    })
    const time = '2026-12-11T12:00:00.000Z'
    workspace.eventLog.append({
      kind: 'review.rejected',
      subjectId: `${RUN_A}/P-001`,
      actor: 'owner',
      time,
      before: { decision: 'pending' },
      after: { decision: 'rejected', decidedAt: time, decidedBy: 'owner' },
    })

    // The file says pending, but the log is the record: no queue, one decision.
    expect(
      reviewQueue({
        cacheDir: workspace.cacheDir,
        registryDir: workspace.registryDir,
        eventLog: workspace.eventLog,
      }).items,
    ).toEqual([])
    expect(
      getProposal({ cacheDir: workspace.cacheDir, eventLog: workspace.eventLog }, `${RUN_A}/P-001`),
    ).toMatchObject({ decision: 'rejected', decidedAt: time, decidedBy: 'owner' })
  })

  it('does not treat a decision that only a file carries as a record', () => {
    const workspace = reviewWorkspace()
    writeProposalFixture(workspace.cacheDir, {
      runId: RUN_A,
      id: 'P-001',
      kind: 'feature',
      createdAt: '2026-12-11T10:00:00.000Z',
      decision: 'accepted',
      decisionFields: {
        decidedAt: '2026-12-11T12:00:00.000Z',
        decidedBy: 'owner',
      },
    })

    // Nothing in the log decided it, so it is still pending for both readers.
    expect(
      reviewQueue({
        cacheDir: workspace.cacheDir,
        registryDir: workspace.registryDir,
        eventLog: workspace.eventLog,
      }).items.map((item) => item.key),
    ).toEqual([`${RUN_A}/P-001`])
    expect(
      getProposal({ cacheDir: workspace.cacheDir, eventLog: workspace.eventLog }, `${RUN_A}/P-001`),
    ).toMatchObject({ decision: 'pending', decidedAt: null, decidedBy: null })
  })

  it('shows one proposal with its excerpt, content, rationale, confidence and run', () => {
    const workspace = reviewWorkspace()
    fourProposals(workspace.cacheDir)

    const ontology = getProposal(
      { cacheDir: workspace.cacheDir, eventLog: workspace.eventLog },
      `${RUN_A}/P-002`,
    )
    expect(ontology).toMatchObject({
      key: `${RUN_A}/P-002`,
      id: 'P-002',
      runId: RUN_A,
      kind: 'ontology',
      title: 'ontology:agent-desk:Area/(root)',
      sourceExcerpts: ['class App:\n    pass\n'],
      sourceEvidence: ['ontology:agent-desk:Area/(root)', 'agent-desk:File/app.py'],
      content: {
        types: [{ name: 'Screen', definition: 'A product surface' }],
        relations: [],
      },
      rationale: 'The slice shows one window that draws its panels.',
      confidence: null,
      decision: 'pending',
      decidedAt: null,
      decidedBy: null,
    })

    const mapping = getProposal(
      { cacheDir: workspace.cacheDir, eventLog: workspace.eventLog },
      `${RUN_B}/P-003`,
    )
    expect(mapping).toMatchObject({
      kind: 'ports_to',
      title: 'Ask panel ports to the IPC channel',
      confidence: 0.6,
      targetEvidence: ['nexuus-bot:File/src/app.ts'],
      content: { summary: 'ports to the target' },
    })
  })

  it('reports an unknown proposal with the full error anatomy', () => {
    const workspace = reviewWorkspace()
    fourProposals(workspace.cacheDir)
    const error = caught(() =>
      getProposal({ cacheDir: workspace.cacheDir, eventLog: workspace.eventLog }, 'run-x/P-999'),
    )
    expect(error).toBeInstanceOf(AtlasError)
    expect(error).toMatchObject({
      code: ATLAS_CODES.proposalUnknown,
      message: 'Unknown proposal: run-x/P-999',
    })
    const atlas = error as AtlasError
    expect(atlas.why).toContain('P-999')
    expect(atlas.fix).toBeTruthy()
    expect(atlas.preserved).toBeTruthy()
  })

  it('refuses a malformed proposal file instead of skipping it', () => {
    const workspace = reviewWorkspace()
    const dir = join(workspace.cacheDir, 'proposals', 'ontology', RUN_A)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'P-001.json'), '{"kind":"ontology"}\n')
    const error = caught(() =>
      reviewQueue({
        cacheDir: workspace.cacheDir,
        registryDir: workspace.registryDir,
        eventLog: workspace.eventLog,
      }),
    )
    expect(error).toMatchObject({ code: ATLAS_CODES.proposalInvalid })
    expect((error as AtlasError).why).toContain('P-001.json')
  })
})
