import { describe, expect, it } from 'vitest'
import { buildOntologyProposal, ontologyAnswerSchema, ontologyProposalSchema } from './ontology.ts'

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

  it('turns a validated answer into a pending proposal with provenance', () => {
    const proposal = buildOntologyProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: {
        key: 'ontology:agent-desk:Area/agent_desk/gui',
        title: 'agent_desk/gui',
        nodeIds: ['agent-desk:File/agent_desk/gui/main.py'],
        files: [{ path: 'agent_desk/gui/main.py', text: 'class MainWindow:\n    pass\n' }],
      },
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
