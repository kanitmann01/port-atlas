import { describe, expect, it } from 'vitest'
import type { RepositoryStatus, StatusReport } from '../api/types.ts'
import { shouldShowStaleBanner, staleDetail } from './stale-banner.ts'

function repository(
  name: string,
  pinnedCommit: string | null,
  head: string | null,
  stale: boolean,
): RepositoryStatus {
  return { name, role: 'source', path: '.', pinnedCommit, head, stale, nodes: 1, edges: 0 }
}

function report(overrides: Partial<StatusReport> = {}): StatusReport {
  return {
    workspace: 'x',
    build: { id: 'b', builtAt: '2026-01-01T00:00:00Z', substrate: 'graphify' },
    stale: true,
    nodes: 1,
    repositories: [repository('agent-desk', 'abcdef1234', 'fedcba4321', true)],
    shared: { nodes: 0, edges: 0, byExtractor: {} },
    totals: { nodes: 1, edges: 0 },
    job: null,
    ...overrides,
  }
}

describe('the stale banner truth', () => {
  it('shows only when a build exists and the graph is stale', () => {
    expect(shouldShowStaleBanner(report())).toBe(true)
    expect(shouldShowStaleBanner(report({ stale: false }))).toBe(false)
    expect(shouldShowStaleBanner(report({ build: null }))).toBe(false)
  })

  it('names each stale repository by its built and current commit', () => {
    expect(staleDetail(report())).toBe('agent-desk built abcdef1, now fedcba4')
  })

  it('keeps the fresh repositories out and joins the stale ones', () => {
    const status = report({
      repositories: [
        repository('agent-desk', 'abcdef1234', 'fedcba4321', true),
        repository('nexuus-bot', '1111111234', '2222224321', false),
        repository('shared', '3333331234', '4444444321', true),
      ],
    })
    expect(staleDetail(status)).toBe(
      'agent-desk built abcdef1, now fedcba4. shared built 3333331, now 4444444',
    )
  })

  it('says unknown when a commit was never recorded', () => {
    const status = report({ repositories: [repository('agent-desk', null, 'fedcba4321', true)] })
    expect(staleDetail(status)).toBe('agent-desk built unknown, now fedcba4')
  })
})
