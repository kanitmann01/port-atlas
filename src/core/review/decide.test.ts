import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { asJson } from '../../shared/json.ts'
import type { OntologyProposal } from '../../swarm/ontology.ts'
import { writeProposal } from '../../swarm/proposals.ts'
import { criteriaGate } from '../criteria/gate.ts'
import { convertAdvisorNote, saveCriteriaDraft } from '../criteria/store.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { addIdentity, ensureIdentityStore, setWorkspaceClassification } from '../identity/store.ts'
import { findPortItem, savePortItem } from '../registry/items.ts'
import {
  completeProposal,
  decideProposal,
  editProposal,
  type ReviewDecisionOptions,
  reviewQueue,
} from './decide.ts'
import {
  REVIEW_TIME,
  type ReviewWorkspace,
  reviewWorkspace,
  writeProposalFixture,
} from './fixture.test-utils.ts'

/**
 * The one point two writers can interleave: just before a rename. The hook
 * fires once, for the target path only, and runs the competing write.
 */
const renameHook = vi.hoisted(() => ({
  target: undefined as string | undefined,
  before: undefined as (() => void) | undefined,
  fail: false,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    default: actual,
    renameSync: (from: string, to: string) => {
      if (to === renameHook.target) {
        if (renameHook.fail) {
          renameHook.fail = false
          renameHook.target = undefined
          throw new Error('injected: the write failed after the event')
        }
        const run = renameHook.before
        if (run !== undefined) {
          renameHook.before = undefined
          run()
        }
      }
      return actual.renameSync(from, to)
    },
  }
})

const RUN = 'run-20261211T100000Z-aaaa'
const KEY = `${RUN}/P-001`
const OTHER = `${RUN}/P-002`

function options(workspace: ReviewWorkspace): ReviewDecisionOptions {
  return {
    cacheDir: workspace.cacheDir,
    registryDir: workspace.registryDir,
    eventLog: workspace.eventLog,
    now: () => new Date(REVIEW_TIME),
  }
}

function queueOptions(workspace: ReviewWorkspace): ReviewDecisionOptions {
  return options(workspace)
}

function caught(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw')
}

function feature(
  workspace: ReviewWorkspace,
  id = 'P-001',
  created = '2026-12-11T10:00:00.000Z',
): string {
  return writeProposalFixture(workspace.cacheDir, {
    runId: RUN,
    id,
    kind: 'feature',
    createdAt: created,
    title: 'Ask panel',
    confidence: 0.8,
  })
}

const ADVISOR_NOTES = [
  { id: 'note-1', text: 'watch the pan race', evidence: ['agent-desk:File/zoom.py'] },
  { id: 'note-2', text: 'resize drops state' },
]

function advisor(workspace: ReviewWorkspace, item = 'F-012', id = 'P-001'): string {
  const dir = join(workspace.cacheDir, 'proposals', 'advisor', RUN)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${id}.json`)
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id,
        runId: RUN,
        kind: 'advisor',
        item,
        title: 'Watch the zoom path',
        module: 'agent-desk:Module/zoom',
        slice: 'advisor:agent-desk:Area/(root)',
        notes: ADVISOR_NOTES,
        sourceEvidence: ['agent-desk:File/zoom.py'],
        rationale: 'The zoom path looks tangled.',
        quotedExcerpts: ['def zoom():\n    pass\n'],
        decision: 'pending',
        createdAt: '2026-12-11T10:00:00.000Z',
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return path
}

function portItem(workspace: ReviewWorkspace, id = 'F-012'): void {
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id,
    title: 'Zoom',
    area: 'Canvas',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
  })
}

function draftCriteria(workspace: ReviewWorkspace): void {
  saveCriteriaDraft({
    registryDir: workspace.registryDir,
    itemId: 'F-012',
    expectedRevision: 0,
    entries: [
      {
        id: 'zoom-follows-pointer',
        tier: 'tier2',
        currentBehaviour: 'Zoom centres on the canvas centre',
        expectedBehaviour: 'Zoom centres on the pointer',
        evidence: ['agent-desk:File/zoom.py'],
      },
    ],
  })
}

function ontology(
  workspace: ReviewWorkspace,
  id = 'P-001',
  types: Array<{ name: string; definition: string }> = [
    { name: 'Screen', definition: 'A product surface' },
  ],
): string {
  return writeProposalFixture(workspace.cacheDir, {
    runId: RUN,
    id,
    kind: 'ontology',
    createdAt: '2026-12-11T10:00:00.000Z',
    types,
    relations: [],
  })
}

describe('review decisions', () => {
  it('accepts a feature proposal, records it as confirmed and empties the queue', () => {
    const workspace = reviewWorkspace()
    const path = feature(workspace)

    const result = decideProposal(options(workspace), KEY, { action: 'accept' })

    expect(result).toMatchObject({
      key: KEY,
      decision: 'accepted',
      decidedAt: REVIEW_TIME,
      decidedBy: 'owner',
      duplicateOf: null,
      ontology: null,
    })
    const events = workspace.eventLog.read()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      kind: 'review.accepted',
      subjectId: KEY,
      actor: 'owner',
      time: REVIEW_TIME,
    })
    expect(events[0]?.before).toMatchObject({ decision: 'pending' })
    expect(events[0]?.after).toMatchObject({
      decision: 'accepted',
      decidedAt: REVIEW_TIME,
      decidedBy: 'owner',
      provenance: 'confirmed',
    })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
      decision: 'accepted',
      provenance: 'confirmed',
    })
    expect(reviewQueue(queueOptions(workspace)).items).toEqual([])

    // Accepting again is a no-op that answers success, never a second event.
    expect(decideProposal(options(workspace), KEY, { action: 'accept' })).toMatchObject({
      decision: 'accepted',
      event: null,
    })
    expect(workspace.eventLog.read()).toHaveLength(1)
  })

  it('rejects and snoozes, and neither proposal returns to the queue', () => {
    const workspace = reviewWorkspace()
    feature(workspace, 'P-001')
    ontology(workspace, 'P-002')

    decideProposal(options(workspace), KEY, { action: 'reject' })
    decideProposal(options(workspace), OTHER, { action: 'snooze' })

    expect(workspace.eventLog.read().map((event) => event.kind)).toEqual([
      'review.rejected',
      'review.snoozed',
    ])
    expect(reviewQueue(queueOptions(workspace)).items).toEqual([])
  })

  it('marks a duplicate of another proposal, named', () => {
    const workspace = reviewWorkspace()
    feature(workspace, 'P-001')
    feature(workspace, 'P-002')

    const result = decideProposal(options(workspace), KEY, {
      action: 'duplicate',
      duplicateOf: OTHER,
    })

    expect(result.decision).toBe('duplicate')
    expect(result.duplicateOf).toBe(OTHER)
    expect(workspace.eventLog.read()[0]?.after).toMatchObject({
      decision: 'duplicate',
      duplicateOf: OTHER,
    })
    expect(reviewQueue(queueOptions(workspace)).items.map((item) => item.key)).toEqual([OTHER])
  })

  it('refuses a duplicate of itself, of a missing proposal, or without a name', () => {
    const workspace = reviewWorkspace()
    const path = feature(workspace)

    const self = caught(() =>
      decideProposal(options(workspace), KEY, { action: 'duplicate', duplicateOf: KEY }),
    )
    expect(self).toMatchObject({ code: ATLAS_CODES.duplicateInvalid })
    expect((self as AtlasError).why).toContain('itself')

    const missing = caught(() =>
      decideProposal(options(workspace), KEY, { action: 'duplicate', duplicateOf: `${RUN}/P-999` }),
    )
    expect(missing).toMatchObject({ code: ATLAS_CODES.duplicateInvalid })
    expect((missing as AtlasError).why).toContain('P-999')

    const unnamed = caught(() => decideProposal(options(workspace), KEY, { action: 'duplicate' }))
    expect(unnamed).toMatchObject({ code: ATLAS_CODES.duplicateInvalid })

    expect(workspace.eventLog.read()).toEqual([])
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ decision: 'pending' })
  })

  it('refuses to decide a proposal twice and keeps the first decision', () => {
    const workspace = reviewWorkspace()
    feature(workspace)
    decideProposal(options(workspace), KEY, { action: 'accept' })

    const error = caught(() => decideProposal(options(workspace), KEY, { action: 'reject' }))

    expect(error).toMatchObject({ code: ATLAS_CODES.proposalDecided })
    expect((error as AtlasError).preserved).toContain('accepted')
    expect(workspace.eventLog.read()).toHaveLength(1)
  })

  it('refuses an unknown proposal with the full error anatomy', () => {
    const workspace = reviewWorkspace()
    const error = caught(() =>
      decideProposal(options(workspace), 'run-x/P-999', { action: 'accept' }),
    )
    expect(error).toBeInstanceOf(AtlasError)
    expect(error).toMatchObject({
      code: ATLAS_CODES.proposalUnknown,
      message: 'Unknown proposal: run-x/P-999',
    })
    const atlas = error as AtlasError
    expect(atlas.why).toBeTruthy()
    expect(atlas.fix).toBeTruthy()
    expect(atlas.preserved).toBeTruthy()
  })

  it('accepts the ontology proposal into registry/ontology.json with its approval record', () => {
    const workspace = reviewWorkspace()
    ontology(workspace, 'P-001', [
      { name: 'Screen', definition: 'A product surface' },
      { name: 'Panel', definition: 'A region inside a screen' },
    ])

    const result = decideProposal(options(workspace), KEY, { action: 'accept' })

    expect(result.ontology).toEqual({
      schemaVersion: 1,
      version: 1,
      types: [
        { name: 'Screen', definition: 'A product surface' },
        { name: 'Panel', definition: 'A region inside a screen' },
      ],
      relations: [],
      approval: { by: 'owner', at: REVIEW_TIME },
    })
    const text = readFileSync(join(workspace.registryDir, 'ontology.json'), 'utf8')
    const written = JSON.parse(text) as Record<string, unknown>
    expect(written).toEqual(result.ontology)
    expect(Object.keys(written)).toEqual([
      'approval',
      'relations',
      'schemaVersion',
      'types',
      'version',
    ])
    expect(workspace.eventLog.read()[0]?.after).toMatchObject({
      decision: 'accepted',
      provenance: 'confirmed',
    })
  })

  it('refuses a second ontology and preserves the approved one', () => {
    const workspace = reviewWorkspace()
    ontology(workspace, 'P-001')
    ontology(workspace, 'P-002')
    decideProposal(options(workspace), KEY, { action: 'accept' })
    const path = join(workspace.registryDir, 'ontology.json')
    const approved = readFileSync(path, 'utf8')

    const error = caught(() => decideProposal(options(workspace), OTHER, { action: 'accept' }))

    expect(error).toMatchObject({ code: ATLAS_CODES.ontologyApproved })
    expect((error as AtlasError).preserved).toContain('version 1')
    expect(readFileSync(path, 'utf8')).toBe(approved)
    expect(workspace.eventLog.read()).toHaveLength(1)
  })

  it('edits the note and the proposed terms before accepting, and the event carries both sides', () => {
    const workspace = reviewWorkspace()
    const path = ontology(workspace)
    const edited = [{ name: 'Screen', definition: 'A window the owner opens' }]

    editProposal(options(workspace), KEY, { note: 'Only the main window', types: edited })

    const editEvent = workspace.eventLog.read()[0]
    expect(editEvent).toMatchObject({
      kind: 'review.edited',
      subjectId: KEY,
      actor: 'owner',
      time: REVIEW_TIME,
    })
    expect(editEvent?.before).toMatchObject({
      decision: 'pending',
      types: [{ name: 'Screen', definition: 'A product surface' }],
    })
    expect(editEvent?.after).toMatchObject({ note: 'Only the main window', types: edited })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
      note: 'Only the main window',
      types: edited,
    })

    decideProposal(options(workspace), KEY, { action: 'accept' })
    const written = JSON.parse(
      readFileSync(join(workspace.registryDir, 'ontology.json'), 'utf8'),
    ) as { types: unknown }
    expect(written.types).toEqual(edited)
    expect(workspace.eventLog.read()[1]?.before).toMatchObject({ types: edited })
  })

  it('refuses a field the proposal kind does not allow', () => {
    const workspace = reviewWorkspace()
    ontology(workspace)
    const path = join(workspace.cacheDir, 'proposals', 'ontology', RUN, 'P-001.json')
    const before = readFileSync(path, 'utf8')

    const error = caught(() => editProposal(options(workspace), KEY, { title: 'A title' }))

    expect(error).toMatchObject({ code: ATLAS_CODES.proposalNotEditable })
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(workspace.eventLog.read()).toEqual([])
  })

  it('refuses an edit that leaves the proposal invalid', () => {
    const workspace = reviewWorkspace()
    ontology(workspace)
    const error = caught(() =>
      editProposal(options(workspace), KEY, {
        types: [{ name: 'not a type', definition: '' }],
      }),
    )
    expect(error).toMatchObject({ code: ATLAS_CODES.proposalInvalid })
  })

  it('refuses to edit a decided proposal', () => {
    const workspace = reviewWorkspace()
    feature(workspace)
    decideProposal(options(workspace), KEY, { action: 'reject' })
    const error = caught(() => editProposal(options(workspace), KEY, { note: 'Too late' }))
    expect(error).toMatchObject({ code: ATLAS_CODES.proposalDecided })
  })

  it('keeps the decision and the file when a retry writes the same proposal mid-decision', () => {
    const workspace = reviewWorkspace()
    const path = ontology(workspace)
    const retry: OntologyProposal = {
      ...(JSON.parse(readFileSync(path, 'utf8')) as OntologyProposal),
      rationale: 'A retried answer',
    }
    renameHook.target = path
    renameHook.before = () => writeProposal(workspace.cacheDir, RUN, retry)

    decideProposal(options(workspace), KEY, { action: 'accept' })

    expect(workspace.eventLog.read().map((event) => event.kind)).toEqual(['review.accepted'])
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
      decision: 'accepted',
      provenance: 'confirmed',
    })
  })

  it('recovers an accept whose files were never written: one event, then the files', () => {
    const workspace = reviewWorkspace()
    const path = ontology(workspace)
    const ontologyFile = join(workspace.registryDir, 'ontology.json')
    renameHook.target = ontologyFile
    renameHook.fail = true

    // The event is appended first, so the failure leaves the record behind.
    expect(() => decideProposal(options(workspace), KEY, { action: 'accept' })).toThrow()
    expect(existsSync(ontologyFile)).toBe(false)
    expect(workspace.eventLog.read().map((event) => event.kind)).toEqual(['review.accepted'])

    // A restart, then the same accept: it completes the writes, logs nothing new.
    const again = decideProposal(options(workspace), KEY, { action: 'accept' })
    expect(again).toMatchObject({ decision: 'accepted', event: null })
    expect(existsSync(ontologyFile)).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
      decision: 'accepted',
      provenance: 'confirmed',
    })
    expect(reviewQueue(options(workspace)).items).toEqual([])
    expect(workspace.eventLog.read()).toHaveLength(1)
  })

  it('reports an incomplete accept after a restart and completes it on request', () => {
    const workspace = reviewWorkspace()
    const path = ontology(workspace)
    const ontologyFile = join(workspace.registryDir, 'ontology.json')
    renameHook.target = ontologyFile
    renameHook.fail = true

    expect(() => decideProposal(options(workspace), KEY, { action: 'accept' })).toThrow()

    // A restart: the log kept the accept, the files are missing, the queue says so.
    const restarted = reviewQueue(options(workspace))
    expect(restarted.items).toEqual([])
    expect(restarted.incomplete).toHaveLength(1)
    expect(restarted.incomplete[0]).toEqual({
      key: KEY,
      id: 'P-001',
      decision: 'accepted',
      missing: ['ontology', 'proposal'],
    })

    const done = completeProposal(options(workspace), KEY)

    expect(done).toMatchObject({
      key: KEY,
      decision: 'accepted',
      completed: ['ontology', 'proposal'],
    })
    expect(existsSync(ontologyFile)).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ decision: 'accepted' })
    expect(reviewQueue(options(workspace)).incomplete).toEqual([])
    expect(workspace.eventLog.read()).toHaveLength(1)
  })

  it('completes a reject, duplicate or snooze whose file write failed, on the second call', () => {
    const requests = [
      { action: 'reject' as const, expected: 'rejected' },
      { action: 'duplicate' as const, duplicateOf: OTHER, expected: 'duplicate' },
      { action: 'snooze' as const, expected: 'snoozed' },
    ]
    for (const { expected, ...request } of requests) {
      const workspace = reviewWorkspace()
      const path = feature(workspace, 'P-001')
      feature(workspace, 'P-002')
      renameHook.target = path
      renameHook.fail = true

      expect(() => decideProposal(options(workspace), KEY, request)).toThrow()
      expect(workspace.eventLog.read()).toHaveLength(1)
      expect(reviewQueue(options(workspace)).incomplete[0]).toMatchObject({
        key: KEY,
        missing: ['proposal'],
      })

      const again = decideProposal(options(workspace), KEY, request)

      expect(again).toMatchObject({ decision: expected, event: null })
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ decision: expected })
      expect(workspace.eventLog.read()).toHaveLength(1)
    }
  })

  it('refuses to complete a proposal with no recorded decision', () => {
    const workspace = reviewWorkspace()
    feature(workspace)
    expect(caught(() => completeProposal(options(workspace), KEY))).toMatchObject({
      code: ATLAS_CODES.proposalPending,
    })
  })

  it('completes an edit whose file write failed, on the same edit again', () => {
    const workspace = reviewWorkspace()
    const path = ontology(workspace)
    renameHook.target = path
    renameHook.fail = true

    expect(() => editProposal(options(workspace), KEY, { note: 'Narrowed' })).toThrow()
    expect(workspace.eventLog.read().map((event) => event.kind)).toEqual(['review.edited'])
    expect(JSON.parse(readFileSync(path, 'utf8'))).not.toMatchObject({ note: 'Narrowed' })

    const edited = editProposal(options(workspace), KEY, { note: 'Narrowed' })

    expect(edited.note).toBe('Narrowed')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ note: 'Narrowed' })
    expect(workspace.eventLog.read()).toHaveLength(1)
  })

  it('writes nothing for an edit that changes nothing', () => {
    const workspace = reviewWorkspace()
    ontology(workspace)
    const same = editProposal(options(workspace), KEY, {
      types: [{ name: 'Screen', definition: 'A product surface' }],
    })
    expect(same.decision).toBe('pending')
    expect(workspace.eventLog.read()).toEqual([])
  })

  it('attaches an accepted advisor proposal notes to existing criteria in one revision (ticket #162)', () => {
    const workspace = reviewWorkspace()
    portItem(workspace)
    draftCriteria(workspace)
    advisor(workspace)

    const result = decideProposal(options(workspace), KEY, { action: 'accept' })

    expect(result).toMatchObject({
      decision: 'accepted',
      advisorNotesAttached: ['note-1', 'note-2'],
    })
    expect(result.advisorNotesSkipped).toBeUndefined()
    const item = findPortItem(workspace.registryDir, 'F-012')
    expect(item?.criteria?.revision).toBe(2)
    expect(item?.criteria?.advisorNotes).toEqual(ADVISOR_NOTES)
    expect(item?.criteria?.entries).toHaveLength(1)
    const gate = criteriaGate(item?.criteria)
    expect(gate.blockers.join(' ')).toContain('advisor note "note-1"')
    expect(gate.blockers.join(' ')).toContain('advisor note "note-2"')
    expect(gate.pendingNotes).toEqual(['note-1', 'note-2'])
    // The decision event came first; the attach then logged through the
    // criteria store event (ticket #162), once.
    expect(workspace.eventLog.read().map((event) => event.kind)).toEqual([
      'criteria.drafted',
      'review.accepted',
      'criteria.advisorNotesAttached',
    ])
    const attachEvent = workspace.eventLog.read().at(-1)
    expect(attachEvent).toMatchObject({ subjectId: 'F-012', actor: 'owner' })
    expect(attachEvent?.after).toMatchObject({ revision: 2, attached: ['note-1', 'note-2'] })
  })

  it('attaches nothing new on a repeat advisor accept or completion, and holds the revision', () => {
    const workspace = reviewWorkspace()
    portItem(workspace)
    draftCriteria(workspace)
    advisor(workspace)
    decideProposal(options(workspace), KEY, { action: 'accept' })
    const eventsAfterAccept = workspace.eventLog.read().length

    const again = decideProposal(options(workspace), KEY, { action: 'accept' })
    expect(again).toMatchObject({
      decision: 'accepted',
      event: null,
      advisorNotesAttached: [],
    })
    expect(again.advisorNotesSkipped).toBeUndefined()

    const done = completeProposal(options(workspace), KEY)
    expect(done.advisorNotesAttached).toEqual([])
    expect(done.advisorNotesSkipped).toBeUndefined()

    const item = findPortItem(workspace.registryDir, 'F-012')
    expect(item?.criteria?.revision).toBe(2)
    expect(item?.criteria?.advisorNotes).toEqual(ADVISOR_NOTES)
    expect(workspace.eventLog.read()).toHaveLength(eventsAfterAccept)
  })

  it('accepts an advisor proposal with no criteria yet, attaches nothing and drafts nothing', () => {
    const workspace = reviewWorkspace()
    portItem(workspace)
    advisor(workspace)

    const result = decideProposal(options(workspace), KEY, { action: 'accept' })

    expect(result).toMatchObject({
      decision: 'accepted',
      advisorNotesAttached: [],
      advisorNotesSkipped: 'no-criteria',
    })
    const item = findPortItem(workspace.registryDir, 'F-012')
    expect(item?.criteria).toBeUndefined()
    expect(workspace.eventLog.read().map((event) => event.kind)).toEqual(['review.accepted'])
    expect(
      JSON.parse(
        readFileSync(join(workspace.cacheDir, 'proposals', 'advisor', RUN, 'P-001.json'), 'utf8'),
      ),
    ).toMatchObject({
      decision: 'accepted',
      provenance: 'confirmed',
    })
  })

  it('accepts an advisor proposal naming an unrecorded item, attaching nothing', () => {
    const workspace = reviewWorkspace()
    advisor(workspace, 'F-999')

    const result = decideProposal(options(workspace), KEY, { action: 'accept' })

    expect(result).toMatchObject({
      decision: 'accepted',
      advisorNotesAttached: [],
      advisorNotesSkipped: 'unknown-item',
    })
    expect(findPortItem(workspace.registryDir, 'F-999')).toBeNull()
  })

  it('leaves non-advisor acceptances and advisor rejections without an attach', () => {
    const workspace = reviewWorkspace()
    portItem(workspace)
    draftCriteria(workspace)
    feature(workspace, 'P-001')

    const featureResult = decideProposal(options(workspace), KEY, { action: 'accept' })
    expect(featureResult.advisorNotesAttached).toEqual([])
    expect(featureResult.advisorNotesSkipped).toBeUndefined()

    advisor(workspace, 'F-012', 'P-002')
    const rejected = decideProposal(options(workspace), OTHER, { action: 'reject', reason: 'no' })
    expect(rejected.advisorNotesAttached).toEqual([])
    expect(rejected.advisorNotesSkipped).toBeUndefined()
    const item = findPortItem(workspace.registryDir, 'F-012')
    expect(item?.criteria?.revision).toBe(1)
    expect(item?.criteria?.advisorNotes).toEqual([])
  })

  it('accepts a criteria-draft proposal as an unapproved draft, idempotently and without advisor conversion (ticket #203)', () => {
    const workspace = reviewWorkspace()
    portItem(workspace)
    draftCriteria(workspace)
    saveCriteriaDraft({
      registryDir: workspace.registryDir,
      itemId: 'F-012',
      expectedRevision: 1,
      entries: [
        {
          id: 'zoom-follows-pointer',
          tier: 'tier2',
          currentBehaviour: 'Zoom centres on the canvas centre',
          expectedBehaviour: 'Zoom centres on the pointer',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
      advisorNotes: [{ id: 'note-1', text: 'watch the pan race' }],
    })
    writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-001',
      kind: 'criteria',
      createdAt: '2026-12-11T10:00:00.000Z',
      item: 'F-012',
      title: 'Criteria draft for F-012',
      entries: [
        {
          id: 'criterion-1',
          tier: 'tier2',
          currentBehaviour: 'Zoom follows the pointer',
          expectedBehaviour: 'Zoom follows the pointer',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
    })

    const result = decideProposal(options(workspace), KEY, { action: 'accept' })
    expect(result).toMatchObject({
      decision: 'accepted',
      criteriaDrafted: { itemId: 'F-012', revision: 3 },
    })
    expect(result.criteriaSkipped).toBeUndefined()
    const item = findPortItem(workspace.registryDir, 'F-012')
    expect(item?.criteria?.revision).toBe(3)
    expect(item?.criteria?.entries.map((entry) => entry.id)).toEqual(['criterion-1'])
    expect(item?.criteria?.approval).toBeUndefined()
    expect(item?.criteria?.advisorNotes).toEqual([{ id: 'note-1', text: 'watch the pan race' }])
    const gate = criteriaGate(item?.criteria)
    expect(gate.passes).toBe(false)
    expect(gate.blockers.join(' ')).toContain('advisor note "note-1"')
    expect(gate.blockers.join(' ')).toContain('not approved by the owner')
    expect(
      workspace.eventLog
        .read()
        .slice(-2)
        .map((event) => event.kind),
    ).toEqual(['review.accepted', 'criteria.drafted'])
    const eventsBeforeRepeat = workspace.eventLog.read().length

    const again = decideProposal(options(workspace), KEY, { action: 'accept' })
    expect(again).toMatchObject({
      decision: 'accepted',
      event: null,
      criteriaDrafted: { itemId: 'F-012', revision: 3 },
    })
    const done = completeProposal(options(workspace), KEY)
    expect(done.criteriaDrafted).toEqual({ itemId: 'F-012', revision: 3 })
    expect(findPortItem(workspace.registryDir, 'F-012')?.criteria?.revision).toBe(3)
    expect(workspace.eventLog.read()).toHaveLength(eventsBeforeRepeat)
  })

  it('skips saving a criteria draft for an unknown item and writes none on rejection', () => {
    const workspace = reviewWorkspace()
    writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-001',
      kind: 'criteria',
      createdAt: '2026-12-11T10:00:00.000Z',
      item: 'F-999',
      title: 'Criteria draft for F-999',
    })
    const accepted = decideProposal(options(workspace), KEY, { action: 'accept' })
    expect(accepted).toMatchObject({
      decision: 'accepted',
      criteriaDrafted: null,
      criteriaSkipped: 'unknown-item',
    })
    expect(findPortItem(workspace.registryDir, 'F-999')).toBeNull()

    const rejecting = reviewWorkspace()
    portItem(rejecting)
    writeProposalFixture(rejecting.cacheDir, {
      runId: RUN,
      id: 'P-001',
      kind: 'criteria',
      createdAt: '2026-12-11T10:00:00.000Z',
      item: 'F-012',
      title: 'Criteria draft for F-012',
    })
    const rejected = decideProposal(options(rejecting), KEY, {
      action: 'reject',
      reason: 'not grounded enough',
    })
    expect(rejected.criteriaDrafted).toBeNull()
    expect(findPortItem(rejecting.registryDir, 'F-012')?.criteria).toBeUndefined()
  })

  it('never lets a validation criteria acceptance overwrite production criteria (D42)', () => {
    const workspace = reviewWorkspace()
    portItem(workspace)
    draftCriteria(workspace)
    const ensured = ensureIdentityStore(workspace.registryDir)
    const ownerCredential = ensured.ownerCredential
    if (ownerCredential === undefined) throw new Error('expected owner credential')
    addIdentity({
      registryDir: workspace.registryDir,
      credential: ownerCredential,
      id: 'validator',
      kind: 'validation',
    })
    setWorkspaceClassification(workspace.registryDir, 'validation', ownerCredential)
    writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-001',
      kind: 'criteria',
      createdAt: '2026-12-11T10:00:00.000Z',
      item: 'F-012',
      title: 'Criteria draft for F-012',
      validationOnly: true,
    })
    const validationOptions = { ...options(workspace), identity: 'validator' }
    const result = decideProposal(validationOptions, KEY, { action: 'accept' })
    expect(result).toMatchObject({
      decision: 'accepted',
      decidedBy: 'validator',
      criteriaDrafted: null,
      criteriaSkipped: 'production-criteria',
    })
    const item = findPortItem(workspace.registryDir, 'F-012')
    expect(item?.criteria?.revision).toBe(1)
    expect(item?.criteria?.validationOnly).toBeUndefined()
    expect(item?.criteria?.entries.map((entry) => entry.id)).toEqual(['zoom-follows-pointer'])
  })

  it('refuses a criteria draft that would invalidate a converted advisor note without writing anything (ticket #203 review)', () => {
    const workspace = reviewWorkspace()
    portItem(workspace)
    saveCriteriaDraft({
      registryDir: workspace.registryDir,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [
        {
          id: 'old-check',
          tier: 'tier2',
          currentBehaviour: 'Zoom centres on the canvas centre',
          expectedBehaviour: 'Zoom centres on the pointer',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
      advisorNotes: [{ id: 'note-1', text: 'watch the pan race' }],
    })
    convertAdvisorNote({
      registryDir: workspace.registryDir,
      itemId: 'F-012',
      expectedRevision: 1,
      noteId: 'note-1',
      by: 'owner',
      criterionId: 'old-check',
      now: () => new Date(REVIEW_TIME),
    })
    const itemPath = join(workspace.registryDir, 'items', 'F-012.json')
    const proposalPath = writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-001',
      kind: 'criteria',
      createdAt: '2026-12-11T10:00:00.000Z',
      item: 'F-012',
      title: 'Criteria draft for F-012',
      entries: [
        {
          id: 'criterion-1',
          tier: 'tier2',
          currentBehaviour: 'Zoom follows the pointer',
          expectedBehaviour: 'Zoom follows the pointer',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
    })
    const itemBefore = readFileSync(itemPath, 'utf8')
    const proposalBefore = readFileSync(proposalPath, 'utf8')
    const eventsBefore = workspace.eventLog.read().length

    const refusal = caught(() => decideProposal(options(workspace), KEY, { action: 'accept' }))
    expect(refusal).toBeInstanceOf(AtlasError)
    expect(refusal).toMatchObject({ code: ATLAS_CODES.criteriaDraftIncompatible })
    expect((refusal as AtlasError).why).toContain(
      'Advisor note note-1 is converted to criterion old-check',
    )
    expect((refusal as AtlasError).fix).toContain('Keep the criterion')
    expect(readFileSync(itemPath, 'utf8')).toBe(itemBefore)
    expect(readFileSync(proposalPath, 'utf8')).toBe(proposalBefore)
    expect(workspace.eventLog.read()).toHaveLength(eventsBefore)
    const queue = reviewQueue(options(workspace))
    expect(queue.items.map((entry) => entry.key)).toEqual([KEY])
    expect(queue.incomplete).toEqual([])

    const repeated = caught(() => decideProposal(options(workspace), KEY, { action: 'accept' }))
    expect(repeated).toMatchObject({ code: ATLAS_CODES.criteriaDraftIncompatible })
    expect(readFileSync(itemPath, 'utf8')).toBe(itemBefore)
    expect(readFileSync(proposalPath, 'utf8')).toBe(proposalBefore)
    expect(workspace.eventLog.read()).toHaveLength(eventsBefore)
  })

  it('preserves a valid converted advisor note when the draft keeps its criterion', () => {
    const workspace = reviewWorkspace()
    portItem(workspace)
    saveCriteriaDraft({
      registryDir: workspace.registryDir,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [
        {
          id: 'old-check',
          tier: 'tier2',
          currentBehaviour: 'old behaviour',
          expectedBehaviour: 'old behaviour',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
      advisorNotes: [{ id: 'note-1', text: 'watch the pan race' }],
    })
    convertAdvisorNote({
      registryDir: workspace.registryDir,
      itemId: 'F-012',
      expectedRevision: 1,
      noteId: 'note-1',
      by: 'owner',
      criterionId: 'old-check',
      now: () => new Date(REVIEW_TIME),
    })
    writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-001',
      kind: 'criteria',
      createdAt: '2026-12-11T10:00:00.000Z',
      item: 'F-012',
      title: 'Criteria draft for F-012',
      entries: [
        {
          id: 'old-check',
          tier: 'tier2',
          currentBehaviour: 'Zoom follows the pointer',
          expectedBehaviour: 'Zoom follows the pointer',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
    })
    const result = decideProposal(options(workspace), KEY, { action: 'accept' })
    expect(result.criteriaDrafted).toEqual({ itemId: 'F-012', revision: 3 })
    const item = findPortItem(workspace.registryDir, 'F-012')
    expect(item?.criteria?.entries[0]?.currentBehaviour).toBe('Zoom follows the pointer')
    expect(item?.criteria?.advisorNotes).toEqual([
      {
        id: 'note-1',
        text: 'watch the pan race',
        disposition: {
          kind: 'converted',
          criterionId: 'old-check',
          by: 'owner',
          at: REVIEW_TIME,
        },
      },
    ])
  })

  it('refuses to complete an already recorded criteria accept when its draft is incompatible', () => {
    const workspace = reviewWorkspace()
    portItem(workspace)
    saveCriteriaDraft({
      registryDir: workspace.registryDir,
      itemId: 'F-012',
      expectedRevision: 0,
      entries: [
        {
          id: 'old-check',
          tier: 'tier2',
          currentBehaviour: 'old behaviour',
          expectedBehaviour: 'old behaviour',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
      advisorNotes: [{ id: 'note-1', text: 'watch the pan race' }],
    })
    convertAdvisorNote({
      registryDir: workspace.registryDir,
      itemId: 'F-012',
      expectedRevision: 1,
      noteId: 'note-1',
      by: 'owner',
      criterionId: 'old-check',
      now: () => new Date(REVIEW_TIME),
    })
    const proposalPath = writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-002',
      kind: 'criteria',
      createdAt: '2026-12-11T10:00:00.000Z',
      item: 'F-012',
      title: 'Criteria draft for F-012',
      entries: [
        {
          id: 'criterion-1',
          tier: 'tier2',
          currentBehaviour: 'Zoom follows the pointer',
          expectedBehaviour: 'Zoom follows the pointer',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
    })
    const proposal = JSON.parse(readFileSync(proposalPath, 'utf8')) as Record<string, unknown>
    workspace.eventLog.append({
      kind: 'review.accepted',
      subjectId: OTHER,
      actor: 'owner',
      time: REVIEW_TIME,
      before: asJson(proposal),
      after: asJson({
        ...proposal,
        decision: 'accepted',
        decidedAt: REVIEW_TIME,
        decidedBy: 'owner',
        provenance: 'confirmed',
      }),
    })
    const itemPath = join(workspace.registryDir, 'items', 'F-012.json')
    const itemBefore = readFileSync(itemPath, 'utf8')
    const proposalBefore = readFileSync(proposalPath, 'utf8')
    const eventsBefore = workspace.eventLog.read().length

    const refusal = caught(() => completeProposal(options(workspace), OTHER))
    expect(refusal).toBeInstanceOf(AtlasError)
    expect(refusal).toMatchObject({ code: ATLAS_CODES.criteriaDraftIncompatible })
    expect(readFileSync(itemPath, 'utf8')).toBe(itemBefore)
    expect(readFileSync(proposalPath, 'utf8')).toBe(proposalBefore)
    expect(workspace.eventLog.read()).toHaveLength(eventsBefore)
  })

  it('refuses a criteria acceptance before logging when the identity lacks criteria.prepare', () => {
    const workspace = reviewWorkspace()
    portItem(workspace)
    const ensured = ensureIdentityStore(workspace.registryDir)
    const ownerCredential = ensured.ownerCredential
    if (ownerCredential === undefined) throw new Error('expected owner credential')
    addIdentity({
      registryDir: workspace.registryDir,
      credential: ownerCredential,
      id: 'proxy',
      kind: 'delegated-operator',
    })
    writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-001',
      kind: 'criteria',
      createdAt: '2026-12-11T10:00:00.000Z',
      item: 'F-012',
      title: 'Criteria draft for F-012',
    })
    expect(() =>
      decideProposal({ ...options(workspace), identity: 'proxy' }, KEY, { action: 'accept' }),
    ).toThrow(/criteria\.prepare|authority/)
    expect(workspace.eventLog.read()).toEqual([])
    expect(findPortItem(workspace.registryDir, 'F-012')?.criteria).toBeUndefined()
  })
})
