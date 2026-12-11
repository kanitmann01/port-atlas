import { describe, expect, it } from 'vitest'
import type { MentionVocabulary } from './common.ts'
import { parsePrd } from './prd.ts'
import { documentedFlowSchema } from './shapes.ts'
import { loadFixture } from './test-utils.ts'

const VOCABULARY: MentionVocabulary = {
  screens: ['Dashboard', 'Inbox', 'Settings'],
  actions: ['Add plugin'],
}

const surfaces = loadFixture('prd/prd-surfaces.md')
const actions = loadFixture('prd/prd-actions.md')

describe('parsePrd', () => {
  it('reads one flow per surface, its requirements as steps', () => {
    const result = parsePrd(surfaces, VOCABULARY)

    expect(result.issues).toEqual([])
    expect(result.flows).toHaveLength(1)
    const flow = result.flows[0]
    if (flow === undefined) throw new Error('expected one flow')
    expect(documentedFlowSchema.parse(flow)).toEqual(flow)
    expect(flow.id).toBe('agent-desk:Flow/prd-s3')
    expect(flow.name).toBe('S3. Plugin wizard ("Describe a plugin")')
    expect(flow.kind).toBe('prd-surfaces')
    expect(flow.sourceDocument).toEqual({
      repository: 'agent-desk',
      path: 'docs/PRD.md',
      startLine: 60,
      endLine: 68,
    })
    expect(flow.steps).toHaveLength(7)
    expect(flow.steps[0]?.index).toBe(1)
    expect(flow.steps[0]?.text).toMatch(/^R3\.1 Entry:/)
    expect(flow.steps.map((step) => step.evidence.startLine)).toEqual([62, 63, 64, 65, 66, 67, 68])
  })

  it('resolves the screen a requirement names and reports an unknown quoted name', () => {
    const flow = parsePrd(surfaces, VOCABULARY).flows[0]
    // Text order: the quoted name comes before the dashboard words.
    expect(flow?.steps[0]?.mentions).toEqual([
      { kind: 'unknown', name: 'Add a plugin' },
      { kind: 'screen', name: 'Dashboard', match: 'case' },
    ])
  })

  it('reads the action inventory as one flow of table rows', () => {
    const result = parsePrd(actions, VOCABULARY)

    expect(result.issues).toEqual([])
    expect(result.flows).toHaveLength(1)
    const flow = result.flows[0]
    expect(flow?.id).toBe('agent-desk:Flow/prd-action-inventory')
    expect(flow?.name).toBe('Action inventory')
    expect(flow?.kind).toBe('prd-actions')
    expect(flow?.steps.map((step) => step.text)).toEqual([
      'A1 Add plugin (wizard commit)',
      'A2 Remove widget',
      'A3 Uninstall plugin',
    ])
    expect(flow?.steps[0]?.mentions).toEqual([
      { kind: 'action', name: 'Add plugin', match: 'exact' },
    ])
    expect(flow?.steps[0]?.evidence.startLine).toBe(88)
  })

  it('reads no flow from an empty document', () => {
    expect(parsePrd({ repository: 'agent-desk', path: 'docs/PRD.md', text: '' })).toEqual({
      flows: [],
      issues: [],
    })
  })

  it('reports a surface with no requirements', () => {
    const result = parsePrd({
      repository: 'agent-desk',
      path: 'docs/PRD.md',
      text: '### S9. Empty surface\n\nJust prose.\n',
    })
    expect(result.flows).toEqual([])
    expect(result.issues).toEqual([
      {
        repository: 'agent-desk',
        path: 'docs/PRD.md',
        line: 1,
        message: 'Surface S9 has no requirements',
      },
    ])
  })

  it('reports an action row without an action and keeps the other rows', () => {
    const result = parsePrd({
      repository: 'agent-desk',
      path: 'docs/PRD.md',
      text: '## 5. Action inventory\n\n| # | Action |\n| --- | --- |\n| A1 |  |\n| A2 | Remove widget |\n',
    })
    expect(result.issues).toEqual([
      { repository: 'agent-desk', path: 'docs/PRD.md', line: 5, message: 'Action A1 has no name' },
    ])
    expect(result.flows[0]?.steps.map((step) => step.text)).toEqual(['A2 Remove widget'])
  })

  it('joins a wrapped requirement with its continuation lines', () => {
    const result = parsePrd({
      repository: 'agent-desk',
      path: 'docs/PRD.md',
      text: '### S1. Dashboard\n\n- R1.1 First line\n  continued.\n- R1.2 Second.\n',
    })
    const steps = result.flows[0]?.steps
    expect(steps?.[0]?.text).toBe('R1.1 First line continued.')
    expect(steps?.[0]?.evidence).toEqual({
      repository: 'agent-desk',
      path: 'docs/PRD.md',
      startLine: 3,
      endLine: 4,
    })
  })
})
