import { describe, expect, it } from 'vitest'
import type { MentionVocabulary } from './common.ts'
import { documentedFlowSchema } from './shapes.ts'
import { loadFixture } from './test-utils.ts'
import { parseTicketSpecs } from './ticket-specs.ts'

const VOCABULARY: MentionVocabulary = { screens: ['Settings'], actions: [] }

const fixture = loadFixture('ticket-specs/ticket-spec.md')

describe('parseTicketSpecs', () => {
  it('reads a ticket spec as one flow of its acceptance criteria', () => {
    const result = parseTicketSpecs(fixture, VOCABULARY)

    expect(result.issues).toEqual([])
    expect(result.flows).toHaveLength(1)
    const flow = result.flows[0]
    if (flow === undefined) throw new Error('expected one flow')
    expect(documentedFlowSchema.parse(flow)).toEqual(flow)
    expect(flow.id).toBe('agent-desk:Flow/ticket-deck-async-01-presentation-timeout-default')
    expect(flow.name).toBe('01: Presentation timeout default 120s, env fallback')
    expect(flow.kind).toBe('ticket-spec')
    expect(flow.sourceDocument).toEqual({
      repository: 'agent-desk',
      path: 'docs/tickets/deck-async/01-presentation-timeout-default.md',
      startLine: 1,
      endLine: 14,
    })
    expect(flow.steps).toHaveLength(6)
    expect(flow.steps.map((step) => step.index)).toEqual([1, 2, 3, 4, 5, 6])
    expect(flow.steps[0]?.text).toBe(
      'With no saved row and no env, a presentation call receives 120.',
    )
    expect(flow.steps[0]?.evidence.startLine).toBe(9)
    expect(flow.steps[5]?.mentions).toEqual([{ kind: 'screen', name: 'Settings', match: 'exact' }])
  })

  it('keeps a ticked criterion as a step', () => {
    const result = parseTicketSpecs({
      repository: 'agent-desk',
      path: 'docs/tickets/x/01-y.md',
      text: '# 01: Y\n\n- [x] Done thing.\n- [ ] Open thing.\n',
    })
    expect(result.flows[0]?.steps.map((step) => step.text)).toEqual(['Done thing.', 'Open thing.'])
  })

  it('falls back to Acceptance lines when a ticket has no checkboxes', () => {
    const result = parseTicketSpecs({
      repository: 'agent-desk',
      path: 'docs/tickets/more-info/01-empty-instruction-form-notice.md',
      text: '# 01: Notice\n\nAcceptance: a form post returns 303.\n',
    })
    expect(result.flows[0]?.steps.map((step) => step.text)).toEqual(['a form post returns 303.'])
  })

  it('reads no flow from an empty document', () => {
    expect(
      parseTicketSpecs({ repository: 'agent-desk', path: 'docs/tickets/x.md', text: '' }),
    ).toEqual({ flows: [], issues: [] })
  })

  it('reads no flow from a ticket without criteria', () => {
    const result = parseTicketSpecs({
      repository: 'agent-desk',
      path: 'docs/tickets/x/01-y.md',
      text: '# 01: Y\n\n**What to build:** something.\n',
    })
    expect(result).toEqual({ flows: [], issues: [] })
  })

  it('reports an empty criterion and keeps the rest', () => {
    const result = parseTicketSpecs({
      repository: 'agent-desk',
      path: 'docs/tickets/x/01-y.md',
      text: '# 01: Y\n\n- [ ] \n- [ ] Real criterion.\n',
    })
    expect(result.issues).toEqual([
      {
        repository: 'agent-desk',
        path: 'docs/tickets/x/01-y.md',
        line: 3,
        message: 'Criterion 1 has no text',
      },
    ])
    expect(result.flows[0]?.steps.map((step) => step.text)).toEqual(['Real criterion.'])
  })

  it('joins a wrapped criterion with its continuation lines', () => {
    const result = parseTicketSpecs({
      repository: 'agent-desk',
      path: 'docs/tickets/x/01-y.md',
      text: '# 01: Y\n\n- [ ] First line\n      continued here.\n- [ ] Second.\n',
    })
    const steps = result.flows[0]?.steps
    expect(steps?.[0]?.text).toBe('First line continued here.')
    expect(steps?.[0]?.evidence).toEqual({
      repository: 'agent-desk',
      path: 'docs/tickets/x/01-y.md',
      startLine: 3,
      endLine: 4,
    })
  })
})
