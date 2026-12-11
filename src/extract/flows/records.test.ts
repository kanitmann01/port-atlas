import { describe, expect, it } from 'vitest'
import type { MentionVocabulary } from './common.ts'
import { parseMvpWalk } from './mvp-walk.ts'
import { flowRecords, stepIdOf } from './records.ts'
import type { DocumentedFlow } from './shapes.ts'
import { loadFixture } from './test-utils.ts'
import type { FlowVocabulary } from './vocabulary.ts'

const vocabulary: FlowVocabulary = {
  screens: [
    { name: 'Dashboard', id: 'agent-desk:Screen/root' },
    { name: 'Inbox', id: 'agent-desk:Screen/inbox' },
    { name: 'Settings', id: 'agent-desk:Screen/settings' },
  ],
  actions: [{ name: '_send_health', id: 'agent-desk:Action/_send_health' }],
}

const mentionVocabulary: MentionVocabulary = {
  screens: vocabulary.screens.map((node) => node.name),
  actions: vocabulary.actions.map((node) => node.name),
}

function mvpFlow(): DocumentedFlow {
  const flow = parseMvpWalk(loadFixture('mvp-walk/mvp-walk.md'), mentionVocabulary).flows[0]
  if (flow === undefined) throw new Error('expected one flow')
  return flow
}

function oneStepFlow(text: string): DocumentedFlow {
  const flow = parseMvpWalk(
    { repository: 'agent-desk', path: 'MVP.md', text: `## The eight steps\n\n1. ${text}\n` },
    mentionVocabulary,
  ).flows[0]
  if (flow === undefined) throw new Error('expected one flow')
  return flow
}

describe('stepIdOf', () => {
  it('turns a Flow id into the id of one of its steps', () => {
    expect(stepIdOf('agent-desk:Flow/mvp-walk', 3)).toBe('agent-desk:FlowStep/mvp-walk/3')
  })
})

describe('flowRecords', () => {
  it('emits one Flow node and one ordered FlowStep node per step', () => {
    const records = flowRecords(mvpFlow(), vocabulary, 'documented-flows')

    const flow = records.nodes.find((node) => node.kind === 'Flow')
    expect(flow?.id).toBe('agent-desk:Flow/mvp-walk')
    expect(flow?.label).toBe('MVP walk')
    expect(flow?.repo).toBe('agent-desk')
    expect(flow?.file).toBe('MVP.md')
    expect(flow?.line).toBe(16)
    expect(flow?.props).toMatchObject({ kind: 'mvp-walk', stepCount: 8 })
    const steps = records.nodes.filter((node) => node.kind === 'FlowStep')
    expect(steps).toHaveLength(8)
    expect(steps.map((node) => node.props.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(steps[0]?.id).toBe('agent-desk:FlowStep/mvp-walk/1')
    expect(steps[0]?.file).toBe('MVP.md')
    expect(steps[0]?.line).toBe(18)
    expect(steps[0]?.props.endLine).toBe(18)
    expect(records.counts).toMatchObject({ flows: 1, steps: 8 })
  })

  it('gives every node and edge the flow provenance', () => {
    const records = flowRecords(mvpFlow(), vocabulary, 'documented-flows')
    expect(records.nodes.every((node) => node.provenance === 'parsed')).toBe(true)
    expect(records.edges.every((edge) => edge.provenance === 'parsed')).toBe(true)
    expect(records.nodes.every((node) => node.extractor === 'documented-flows')).toBe(true)
  })

  it('orders the steps under their flow with step_of edges', () => {
    const records = flowRecords(mvpFlow(), vocabulary, 'documented-flows')
    const stepOf = records.edges.filter((edge) => edge.relation === 'step_of')
    expect(stepOf).toHaveLength(8)
    expect(stepOf[0]).toEqual({
      id: 'agent-desk:FlowStep/mvp-walk/1|step_of|agent-desk:Flow/mvp-walk',
      source: 'agent-desk:FlowStep/mvp-walk/1',
      target: 'agent-desk:Flow/mvp-walk',
      relation: 'step_of',
      props: { index: 1 },
      provenance: 'parsed',
    })
  })

  it('links an exact-case screen name and never a lower-case variant', () => {
    const records = flowRecords(mvpFlow(), vocabulary, 'documented-flows')
    const references = records.edges.filter((edge) => edge.relation === 'references')
    // Step 1 says "dashboard" in lower case: a variant, not a link.
    expect(references.some((edge) => edge.source === 'agent-desk:FlowStep/mvp-walk/1')).toBe(false)
    const first = records.nodes.find((node) => node.id === 'agent-desk:FlowStep/mvp-walk/1')
    expect(first?.props.caseVariants).toEqual([{ kind: 'screen', name: 'Dashboard' }])
    // Step 2 says "Inbox" with the screen's exact spelling: linked.
    expect(references).toContainEqual(
      expect.objectContaining({
        source: 'agent-desk:FlowStep/mvp-walk/2',
        target: 'agent-desk:Screen/inbox',
      }),
    )
    expect(records.counts.screenLinks).toBeGreaterThan(0)
    expect(records.counts.actionLinks).toBe(0)
  })

  it('links an action named exactly, and counts it apart from a screen', () => {
    const records = flowRecords(oneStepFlow('Press _send_health now.'), vocabulary, 'flows')
    expect(records.counts).toMatchObject({ screenLinks: 0, actionLinks: 1 })
    expect(records.edges).toContainEqual(
      expect.objectContaining({
        source: 'agent-desk:FlowStep/mvp-walk/1',
        target: 'agent-desk:Action/_send_health',
        relation: 'references',
      }),
    )
  })

  it('gives an unknown mention no edge but keeps it on the step and in the result', () => {
    const records = flowRecords(
      oneStepFlow('Click "Try it with sample data".'),
      vocabulary,
      'flows',
    )
    expect(records.edges.filter((edge) => edge.relation === 'references')).toEqual([])
    expect(records.unknown).toEqual(['Try it with sample data'])
    expect(records.counts.unknownMentions).toBe(1)
    expect(records.nodes[1]?.props.unknown).toEqual(['Try it with sample data'])
  })
})
