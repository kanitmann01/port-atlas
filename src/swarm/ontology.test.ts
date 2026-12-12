import { describe, expect, it } from 'vitest'
import {
  buildOntologyProposal,
  mergeOntologyAnswers,
  ontologyAnswerSchema,
  ontologyProposalSchema,
} from './ontology.ts'
import type { PlannedSlice } from './planning.ts'

/** A planned slice with an empty report: these tests never read the planning report. */
function testSlice(fields: Omit<PlannedSlice, 'report' | 'aliases'>): PlannedSlice {
  return {
    ...fields,
    report: {
      filesIncluded: 0,
      filesCut: 0,
      charsIncluded: 0,
      charsCut: 0,
      charsWindowCut: 0,
      missingPaths: [],
      pastEndCitations: [],
      truncated: false,
    },
    aliases: [],
  }
}

describe('the ontology task', () => {
  it('accepts an answer of types and relations and rejects one that does not match', () => {
    const answer = {
      types: [
        {
          name: 'Screen',
          definition: 'A product surface the owner navigates to',
          evidence: ['gui/main.py'],
        },
        { name: 'Panel', definition: 'A region inside a screen' },
      ],
      relations: [
        { name: 'renders', definition: 'A screen draws a panel', from: ['Screen'], to: ['Panel'] },
      ],
      rationale: 'The GUI is built from screens that draw panels.',
    }
    expect(ontologyAnswerSchema.safeParse(answer).success).toBe(true)
    expect(ontologyAnswerSchema.safeParse({ types: 'nope', relations: [] }).success).toBe(false)
    expect(
      ontologyAnswerSchema.safeParse({ types: [{ name: 'Screen' }], relations: [] }).success,
    ).toBe(false)
    expect(ontologyAnswerSchema.safeParse({ types: [], relations: [], extra: true }).success).toBe(
      false,
    )
  })

  it('rejects an empty answer and a relation end no type backs', () => {
    const empty = ontologyAnswerSchema.safeParse({ types: [], relations: [] })
    expect(empty.success).toBe(false)
    if (!empty.success) expect(empty.error.issues[0]?.message).toContain('at least one')

    const unknownEnd = ontologyAnswerSchema.safeParse({
      types: [{ name: 'Screen', definition: 'A surface' }],
      relations: [{ name: 'renders', definition: 'Draws', from: ['Screen'], to: ['Nope'] }],
    })
    expect(unknownEnd.success).toBe(false)

    // The floor vocabulary counts too, and matching is case-insensitive.
    const floorEnd = ontologyAnswerSchema.safeParse({
      types: [],
      relations: [{ name: 'contains', definition: 'Holds', from: ['module'], to: ['Screen'] }],
    })
    expect(floorEnd.success).toBe(true)
  })

  it('merges answers case-insensitively, keeping the first spelling and recording the merge', () => {
    const merged = mergeOntologyAnswers([
      {
        types: [
          { name: 'Screen', definition: 'first' },
          { name: 'screen', definition: 'second' },
        ],
        relations: [
          { name: 'renders', definition: 'first' },
          { name: 'Renders', definition: 'second' },
        ],
      },
      { types: [{ name: 'Panel', definition: 'a panel' }], relations: [] },
    ])
    expect(merged.types.map((term) => term.name)).toEqual(['Screen', 'Panel'])
    expect(merged.types[0]?.definition).toBe('first')
    expect(merged.relations.map((relation) => relation.name)).toEqual(['renders'])
    expect(merged.mergeNotes).toEqual([
      { kind: 'type', kept: 'Screen', dropped: 'screen' },
      { kind: 'relation', kept: 'renders', dropped: 'Renders' },
    ])
  })

  it('carries the review decision, who decided and the owner note', () => {
    const pending = buildOntologyProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: testSlice({
        key: 'ontology:agent-desk:Area/(root)',
        title: '(root)',
        nodeIds: [],
        files: [],
      }),
      answer: { types: [{ name: 'Screen', definition: 'A product surface' }], relations: [] },
      createdAt: '2026-12-11T10:00:00.000Z',
    })
    expect(pending.decision).toBe('pending')
    const decided = ontologyProposalSchema.parse({
      ...pending,
      decision: 'accepted',
      decidedAt: '2026-12-11T12:00:00.000Z',
      decidedBy: 'owner',
      note: 'Narrowed to the GUI windows',
      provenance: 'confirmed',
    })
    expect(decided.decision).toBe('accepted')
    expect(decided.decidedBy).toBe('owner')
    expect(decided.note).toBe('Narrowed to the GUI windows')
    expect(ontologyProposalSchema.safeParse({ ...pending, decision: 'maybe' }).success).toBe(false)
  })

  it('turns a validated answer into a pending proposal with provenance', () => {
    const proposal = buildOntologyProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: testSlice({
        key: 'ontology:agent-desk:Area/agent_desk/gui',
        title: 'agent_desk/gui',
        nodeIds: ['agent-desk:File/agent_desk/gui/main.py'],
        files: [{ path: 'agent_desk/gui/main.py', text: 'class MainWindow:\n    pass\n' }],
      }),
      answer: {
        types: [{ name: 'Screen', definition: 'A product surface', evidence: ['main.py'] }],
        relations: [],
        rationale: 'One window class.',
      },
      createdAt: '2026-12-11T10:00:00.000Z',
    })
    expect(ontologyProposalSchema.parse(proposal)).toEqual(proposal)
    expect(proposal.id).toBe('P-001')
    expect(proposal.kind).toBe('ontology')
    expect(proposal.decision).toBe('pending')
    expect(proposal.slice).toBe('ontology:agent-desk:Area/agent_desk/gui')
    expect(proposal.sourceEvidence).toEqual([
      'ontology:agent-desk:Area/agent_desk/gui',
      'agent-desk:File/agent_desk/gui/main.py',
      'agent_desk/gui/main.py',
    ])
    expect(proposal.quotedExcerpts[0]).toContain('class MainWindow')
  })
})
