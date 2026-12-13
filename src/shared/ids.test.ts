import { describe, expect, it } from 'vitest'
import type { ParsedNodeId } from './ids.ts'
import { isNodeId, itemIdSchema, nodeIdSchema, parseNodeId } from './ids.ts'

const VALID: Array<[string, ParsedNodeId]> = [
  ['nexuus-bot:IpcChannel/ask:start', { repo: 'nexuus-bot', local: 'IpcChannel/ask:start' }],
  ['agent-desk:Route/api/ask', { repo: 'agent-desk', local: 'Route/api/ask' }],
  ['shared:Doc/specs/port-map.md', { repo: 'shared', local: 'Doc/specs/port-map.md' }],
  ['F-012', { repo: 'item', local: 'F-012' }],
  ['F-12345', { repo: 'item', local: 'F-12345' }],
  ['legacy-app:Screen/main', { repo: 'legacy-app', local: 'Screen/main' }],
]

const INVALID = [
  '',
  'F-12',
  'nexuus-bot:',
  'nexuus-bot:noKind',
  'shared:Doc',
  'nexuus-bot:IpcChannel/ ask',
  ':Module/x',
  'nexuus-bot:9Kind/x',
  'item:F-012',
]

describe('parseNodeId', () => {
  it.each(VALID)('parses %s', (id, expected) => {
    expect(parseNodeId(id)).toEqual(expected)
    expect(isNodeId(id)).toBe(true)
    expect(nodeIdSchema.parse(id)).toBe(id)
  })

  it.each(INVALID)('rejects %j', (id) => {
    expect(parseNodeId(id)).toBeNull()
    expect(isNodeId(id)).toBe(false)
    expect(nodeIdSchema.safeParse(id).success).toBe(false)
  })
})

describe('itemIdSchema', () => {
  it('accepts F-012', () => {
    expect(itemIdSchema.parse('F-012')).toBe('F-012')
  })

  it.each(['F-12', 'f-012', 'F-abc', 'F-012-extra'])('rejects %s', (id) => {
    expect(itemIdSchema.safeParse(id).success).toBe(false)
  })
})
