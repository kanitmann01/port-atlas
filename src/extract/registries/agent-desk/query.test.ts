import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { GraphStore } from '../../../core/graph/store.ts'
import { run } from './index.ts'
import { substrateFile } from './test-utils.ts'

/** A small export sampled from agent-desk's registries, read-only. */
const FIXTURE = fileURLToPath(
  new URL('../../../../test/fixtures/agent-desk-export', import.meta.url),
)

const META = {
  builtAt: '2026-12-10T09:30:00.000Z',
  substrate: 'graphify-ts' as const,
  repos: {
    'agent-desk': { commit: 'abc1234', exportedAt: '2026-12-10T09:30:00.000Z' },
    'nexuus-bot': { commit: 'def5678', exportedAt: '2026-12-10T09:30:00.000Z' },
  },
}

describe('the map query layer', () => {
  it('filters, pages and reads one node with its edges', async () => {
    const result = await run({ exportDir: FIXTURE, commit: 'abc1234' })
    const store = new GraphStore(':memory:')
    try {
      const build = store.createBuild(META)
      store.setCurrentBuild(build.id)
      // The registry edges name File nodes the substrate produces; this unit
      // test loads them itself because no substrate runs here.
      const files = [
        'frontend/src/App.tsx',
        'frontend/src/assistant/AssistantApp.tsx',
        'frontend/src/inbox/InboxApp.tsx',
        'src/app/settings.py',
      ].map((path) => substrateFile(path))
      store.writeGraph(build.id, [...result.nodes, ...files], result.edges)

      // Every node is agent-desk's, and each kind is listed with its hand count.
      expect(store.listNodes({ repo: 'agent-desk' }).total).toBe(26)
      const kinds = [
        ['Route', 5],
        ['Screen', 4],
        ['Action', 5],
        ['Setting', 4],
        ['Preference', 1],
        ['Module', 1],
        ['LoopStep', 2],
        ['File', 4],
      ] as const
      for (const [kind, total] of kinds) {
        expect(store.listNodes({ repo: 'agent-desk', kind }).total).toBe(total)
      }

      const routes = store.listNodes({ repo: 'agent-desk', kind: 'Route' })
      expect(routes.nodes.map((node) => node.id)).toEqual([
        'agent-desk:Route/GET:/',
        'agent-desk:Route/GET:/agents/templates/:prefix:arg=rest',
        'agent-desk:Route/GET:/agents/templates/thumb',
        'agent-desk:Route/GET:/inbox',
        'agent-desk:Route/POST:/api/inbox/snooze',
      ])

      // Paging happens before the nodes come back, and the total is the whole match.
      const page = store.listNodes({ repo: 'agent-desk', kind: 'Route', limit: 2, offset: 1 })
      expect(page.total).toBe(5)
      expect(page.nodes.map((node) => node.id)).toEqual([
        'agent-desk:Route/GET:/agents/templates/:prefix:arg=rest',
        'agent-desk:Route/GET:/agents/templates/thumb',
      ])

      // Case-insensitive search over id, label and file.
      expect(store.listNodes({ q: 'snooze' }).nodes.map((node) => node.id)).toEqual([
        'agent-desk:Action/_inbox_snooze',
        'agent-desk:Route/POST:/api/inbox/snooze',
      ])

      // One node's detail: the edges it takes part in, in and out.
      const detail = store.getEdgesOf('agent-desk:Route/GET:/inbox')
      expect(detail.map((edge) => [edge.source, edge.relation, edge.target])).toEqual([
        ['agent-desk:Route/GET:/inbox', 'renders', 'agent-desk:Screen/inbox'],
        ['agent-desk:Route/GET:/inbox', 'triggers', 'agent-desk:Action/_send_inbox'],
      ])
    } finally {
      store.close()
    }
  })
})
