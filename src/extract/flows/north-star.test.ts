import { describe, expect, it } from 'vitest'
import type { MentionVocabulary } from './common.ts'
import { parseNorthStar } from './north-star.ts'
import { documentedFlowSchema } from './shapes.ts'
import { loadFixture } from './test-utils.ts'

const VOCABULARY: MentionVocabulary = { screens: ['Inbox', 'Settings'], actions: ['pnpm eval'] }

const statements = loadFixture('north-star/north-star-path.md')
const evidence = loadFixture('north-star/north-star-evidence.md')

describe('parseNorthStar', () => {
  it('reads one flow per statement, each with the statement and its evidence', () => {
    const result = parseNorthStar(statements, evidence, VOCABULARY)

    expect(result.issues).toEqual([])
    expect(result.flows.map((flow) => flow.name)).toEqual([
      'North Star: Arrival',
      'North Star: It already knows',
      'North Star: One conversation',
    ])
    expect(result.flows.map((flow) => flow.id)).toEqual([
      'nexuus-bot:Flow/north-star-1',
      'nexuus-bot:Flow/north-star-2',
      'nexuus-bot:Flow/north-star-3',
    ])
    for (const flow of result.flows) expect(documentedFlowSchema.parse(flow)).toEqual(flow)
    const first = result.flows[0]
    expect(first?.kind).toBe('north-star')
    expect(first?.sourceDocument).toEqual({
      repository: 'nexuus-bot',
      path: 'docs/north-star-path.md',
      startLine: 54,
      endLine: 54,
    })
    expect(first?.steps.map((step) => step.evidence.startLine)).toEqual([54, 15])
    expect(first?.steps[1]?.evidence.endLine).toBe(19)
  })

  it('keeps a statement whose evidence is missing as a one-step flow', () => {
    const result = parseNorthStar(statements, evidence, VOCABULARY)
    expect(result.flows[2]?.steps).toHaveLength(1)
  })

  it('reads the statement wording and resolves names it mentions', () => {
    const result = parseNorthStar(
      { ...statements, text: '| # | Statement |\n| --- | --- |\n| 1 | Open Settings first. |\n' },
      undefined,
      VOCABULARY,
    )
    const step = result.flows[0]?.steps[0]
    expect(step?.text).toBe('Open Settings first.')
    expect(step?.mentions).toEqual([{ kind: 'screen', name: 'Settings', match: 'exact' }])
  })

  it('reads no flow from empty documents', () => {
    const empty = {
      repository: 'nexuus-bot' as const,
      path: 'docs/north-star-path.md',
      text: '',
    }
    expect(parseNorthStar(empty, undefined)).toEqual({ flows: [], issues: [] })
  })

  it('reports a statement row without a statement', () => {
    const result = parseNorthStar(
      {
        repository: 'nexuus-bot',
        path: 'docs/north-star-path.md',
        text: '| # | Statement | Status |\n| --- | --- | --- |\n| 1 |  | Partial |\n',
      },
      undefined,
    )
    expect(result.flows).toEqual([])
    expect(result.issues).toEqual([
      {
        repository: 'nexuus-bot',
        path: 'docs/north-star-path.md',
        line: 3,
        message: 'Statement 1 has no wording',
      },
    ])
  })

  it('reports a repeated statement number and keeps the first', () => {
    const result = parseNorthStar(
      {
        repository: 'nexuus-bot',
        path: 'docs/north-star-path.md',
        text: '| # | Statement |\n| --- | --- |\n| 1 | First. |\n| 1 | Second. |\n',
      },
      undefined,
    )
    expect(result.flows).toHaveLength(1)
    expect(result.flows[0]?.steps[0]?.text).toBe('First.')
    expect(result.issues).toEqual([
      {
        repository: 'nexuus-bot',
        path: 'docs/north-star-path.md',
        line: 4,
        message: 'Statement 1 appears more than once',
      },
    ])
  })

  it('uses the evidence item with the matching number, whatever its order', () => {
    const result = parseNorthStar(
      {
        repository: 'nexuus-bot',
        path: 'docs/north-star-path.md',
        text: '| # | Statement |\n| --- | --- |\n| 2 | Second. |\n',
      },
      {
        repository: 'nexuus-bot',
        path: 'docs/north-star-evidence.md',
        text: '1. First evidence.\n2. Second evidence,\n   wrapped.\n',
      },
    )
    const steps = result.flows[0]?.steps
    expect(steps).toHaveLength(2)
    expect(steps?.[1]?.text).toBe('Second evidence, wrapped.')
    expect(steps?.[1]?.evidence).toEqual({
      repository: 'nexuus-bot',
      path: 'docs/north-star-evidence.md',
      startLine: 2,
      endLine: 3,
    })
  })
})
