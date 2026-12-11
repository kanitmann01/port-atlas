import { describe, expect, it } from 'vitest'
import { documentedFlowSchema } from './shapes.ts'
import { loadFixture } from './test-utils.ts'
import { parseTodos } from './todos.ts'

const fixture = loadFixture('todos/todos.md')

describe('parseTodos', () => {
  it('reads each ticket chain as a flow of its ticket references', () => {
    const result = parseTodos(fixture)

    expect(result.issues).toEqual([])
    expect(result.flows).toHaveLength(2)
    for (const flow of result.flows) expect(documentedFlowSchema.parse(flow)).toEqual(flow)
    const queue = result.flows[0]
    expect(queue?.id).toBe('nexuus-bot:Flow/todos-chain-1')
    expect(queue?.name).toBe('Todos chain 1')
    expect(queue?.kind).toBe('todos-chain')
    expect(queue?.sourceDocument).toEqual({
      repository: 'nexuus-bot',
      path: 'docs/engagement/todos.md',
      startLine: 25,
      endLine: 25,
    })
    expect(queue?.steps.map((step) => step.text)).toEqual([
      '#40',
      '#41',
      '#42',
      '#43..#46 (#8)',
      '#47..#49 (#9)',
      '#50/#51 (#10)',
      '#55..#58 (#11)',
    ])
    expect(queue?.steps.map((step) => step.index)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(queue?.steps.every((step) => step.evidence.startLine === 25)).toBe(true)
    expect(queue?.steps[0]?.mentions).toEqual([])
  })

  it('reads a chain written inside a prose line', () => {
    const second = parseTodos(fixture).flows[1]
    expect(second?.steps.map((step) => step.text)).toEqual(['#40', '#41', '#42'])
    expect(second?.steps[0]?.evidence.startLine).toBe(27)
  })

  it('reads no flow from an empty document', () => {
    expect(
      parseTodos({ repository: 'nexuus-bot', path: 'docs/engagement/todos.md', text: '' }),
    ).toEqual({ flows: [], issues: [] })
  })

  it('ignores an arrow line that is not a ticket chain', () => {
    const result = parseTodos({
      repository: 'nexuus-bot',
      path: 'docs/engagement/todos.md',
      text: '- `ask-context.ts` -> `gatherAskContext()` per D78, see #133.\n',
    })
    expect(result).toEqual({ flows: [], issues: [] })
  })

  it('reports a broken chain instead of guessing it', () => {
    const result = parseTodos({
      repository: 'nexuus-bot',
      path: 'docs/engagement/todos.md',
      text: '#40 -> -> #42\n',
    })
    expect(result.flows).toEqual([])
    expect(result.issues).toEqual([
      {
        repository: 'nexuus-bot',
        path: 'docs/engagement/todos.md',
        line: 1,
        message: 'Chain has no run of two steps',
      },
    ])
  })

  it('splits a chain around a step that is not a ticket reference', () => {
    const result = parseTodos({
      repository: 'nexuus-bot',
      path: 'docs/engagement/todos.md',
      text: '#1 -> #2 -> prose -> #3 -> #4\n',
    })
    expect(result.flows.map((flow) => flow.steps.map((step) => step.text))).toEqual([
      ['#1', '#2'],
      ['#3', '#4'],
    ])
    expect(result.flows.map((flow) => flow.id)).toEqual([
      'nexuus-bot:Flow/todos-chain-1',
      'nexuus-bot:Flow/todos-chain-2',
    ])
  })
})
