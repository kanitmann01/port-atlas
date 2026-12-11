import { describe, expect, it } from 'vitest'
import type { MentionVocabulary } from './common.ts'
import { parseMvpWalk } from './mvp-walk.ts'
import { documentedFlowSchema } from './shapes.ts'
import { loadFixture } from './test-utils.ts'

const VOCABULARY: MentionVocabulary = {
  screens: [
    'Dashboard',
    'Inbox',
    'Calendar',
    'Assistant',
    'Agents',
    'Memory',
    'Mail',
    'Plugins',
    'Settings',
  ],
  actions: [],
}

describe('parseMvpWalk', () => {
  it('reads the eight steps of the MVP walk as one flow', () => {
    const result = parseMvpWalk(loadFixture('mvp-walk/mvp-walk.md'), VOCABULARY)

    expect(result.issues).toEqual([])
    expect(result.flows).toHaveLength(1)
    const flow = result.flows[0]
    if (flow === undefined) throw new Error('expected one flow')
    expect(documentedFlowSchema.parse(flow)).toEqual(flow)
    expect(flow.id).toBe('agent-desk:Flow/mvp-walk')
    expect(flow.name).toBe('MVP walk')
    expect(flow.kind).toBe('mvp-walk')
    expect(flow.provenance).toBe('parsed')
    expect(flow.sourceDocument).toEqual({
      repository: 'agent-desk',
      path: 'MVP.md',
      startLine: 16,
      endLine: 25,
    })
    expect(flow.steps.map((step) => step.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(flow.steps.map((step) => step.evidence.startLine)).toEqual([
      18, 19, 20, 21, 22, 23, 24, 25,
    ])
    expect(flow.steps.every((step) => step.evidence.endLine === step.evidence.startLine)).toBe(true)
  })

  it('keeps the step wording and resolves the screens it names', () => {
    const flow = parseMvpWalk(loadFixture('mvp-walk/mvp-walk.md'), VOCABULARY).flows[0]
    const first = flow?.steps[0]
    expect(first?.text).toBe(
      'Fresh desk (2 minutes). Launch on an empty data folder. The dashboard shows the Get started strip with three steps (AI, workbook, Connect Outlook), the sample offer, and nothing reading "connected". No console errors.',
    )
    expect(first?.mentions).toEqual([{ kind: 'screen', name: 'Dashboard', match: 'case' }])
    const third = flow?.steps[2]
    expect(third?.mentions.map((mention) => mention.name)).toContain('Settings')
  })

  it('reports a quoted name that matches no screen or action as unknown', () => {
    const flow = parseMvpWalk(loadFixture('mvp-walk/mvp-walk.md'), VOCABULARY).flows[0]
    const unknowns = flow?.steps[1]?.mentions.filter((mention) => mention.kind === 'unknown')
    expect(unknowns?.map((mention) => mention.name)).toEqual([
      'Try it with sample data',
      'Sample data',
    ])
  })

  it('reads no flow from an empty document', () => {
    expect(parseMvpWalk({ repository: 'agent-desk', path: 'MVP.md', text: '' })).toEqual({
      flows: [],
      issues: [],
    })
  })

  it('reads no flow when the document has no steps section', () => {
    const result = parseMvpWalk({
      repository: 'agent-desk',
      path: 'MVP.md',
      text: '# Something else\n\nNo steps here.\n',
    })
    expect(result).toEqual({ flows: [], issues: [] })
  })

  it('reports a steps section with no numbered steps', () => {
    const result = parseMvpWalk({
      repository: 'agent-desk',
      path: 'MVP.md',
      text: '## The eight steps\n\nNothing yet.\n',
    })
    expect(result.flows).toEqual([])
    expect(result.issues).toEqual([
      {
        repository: 'agent-desk',
        path: 'MVP.md',
        line: 1,
        message: 'The eight steps section has no steps',
      },
    ])
  })

  it('reports an empty step and keeps reading the rest', () => {
    const result = parseMvpWalk({
      repository: 'agent-desk',
      path: 'MVP.md',
      text: '## The eight steps\n\n1. \n2. Open Settings.\n',
    })
    expect(result.issues).toEqual([
      { repository: 'agent-desk', path: 'MVP.md', line: 3, message: 'Step 1 has no text' },
    ])
    expect(result.flows[0]?.steps).toHaveLength(1)
    expect(result.flows[0]?.steps[0]?.text).toBe('Open Settings.')
  })

  it('stops at the next section heading', () => {
    const result = parseMvpWalk({
      repository: 'agent-desk',
      path: 'MVP.md',
      text: '## The eight steps\n\n1. First.\n\n## What is not in the walk\n\n2. Not a step.\n',
    })
    expect(result.flows[0]?.steps.map((step) => step.text)).toEqual(['First.'])
  })

  it('joins a wrapped step with its continuation lines', () => {
    const result = parseMvpWalk({
      repository: 'agent-desk',
      path: 'MVP.md',
      text: '## The eight steps\n\n1. First line\n   continued here.\n2. Second.\n',
    })
    const steps = result.flows[0]?.steps
    expect(steps?.[0]?.text).toBe('First line continued here.')
    expect(steps?.[0]?.evidence).toEqual({
      repository: 'agent-desk',
      path: 'MVP.md',
      startLine: 3,
      endLine: 4,
    })
    expect(steps?.[1]?.text).toBe('Second.')
  })
})
