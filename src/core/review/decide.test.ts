import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { OntologyProposal } from '../../swarm/ontology.ts'
import { writeProposal } from '../../swarm/proposals.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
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
})
