// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { StatusReport } from '../api/types.ts'
import { buildSentence } from './FirstRunScreen.tsx'

const status: StatusReport = {
  workspace: 'workspace',
  build: { id: 'build-1', builtAt: '2026-12-11T10:00:00.000Z', substrate: 'graphify' },
  stale: false,
  repositories: [
    {
      name: 'agent-desk',
      role: 'source',
      path: 'source',
      pinnedCommit: 'aaaaaaa1',
      head: 'aaaaaaa1',
      stale: false,
      nodes: 10,
      edges: 5,
    },
    {
      name: 'nexuus-bot',
      role: 'target',
      path: 'target',
      pinnedCommit: 'bbbbbbb2',
      head: 'bbbbbbb2',
      stale: false,
      nodes: 20,
      edges: 8,
    },
  ],
  shared: { nodes: 7, edges: 3, byExtractor: {} },
  totals: { nodes: 37, edges: 16 },
  nodes: 37,
  job: null,
}

describe('buildSentence', () => {
  it('counts the shared evidence in the node total', () => {
    expect(buildSentence(status)).toBe(
      'The graph is built from agent-desk at aaaaaaa and nexuus-bot at bbbbbbb (37 nodes, 7 of them shared evidence).',
    )
  })
})
