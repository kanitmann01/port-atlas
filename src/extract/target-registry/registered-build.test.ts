import { copyFileSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSeam,
  git,
  openSeamStore,
  parseJson,
  runAsProcess,
  type Seam,
} from '../../cli/seam.test-utils.ts'
import type { StatusReport } from '../status.ts'

const REGISTERED_FIXTURE = fileURLToPath(
  new URL('../../../test/fixtures/target-registry/registered', import.meta.url),
)

const seams: Seam[] = []

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

function copyTree(from: string, to: string): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) {
      mkdirSync(target, { recursive: true })
      copyTree(source, target)
    } else {
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(source, target)
    }
  }
}

/** A workspace whose target repository holds the registered-build fixture. */
function builtSeam(): Seam {
  const seam = createSeam()
  seams.push(seam)
  copyTree(REGISTERED_FIXTURE, seam.target)
  git(seam.target, 'add', '-A')
  git(seam.target, 'commit', '-q', '-m', 'registries')
  expect(
    runAsProcess(seam, [
      'init',
      '--source',
      seam.source,
      '--target',
      seam.target,
      '--owner',
      'acme',
    ]).code,
  ).toBe(0)
  expect(runAsProcess(seam, ['build']).code).toBe(0)
  return seam
}

describe('registered target registry extractor', () => {
  it('loads its facts into the build and reports them by extractor', () => {
    const seam = builtSeam()
    const status = runAsProcess(seam, ['status', '--json'])
    expect(status.code).toBe(0)

    const report = parseJson<StatusReport>(status)
    const target = report.repositories.find((repository) => repository.name === 'nexuus-bot')
    // Hand count from the fixture: 2 IpcChannel, 2 Screen and 5 Action (1
    // handler, 2 call sites, 2 view predicates); 7 edges (1 channel to
    // handler, 2 call site to channel, 2 view predicate to screen, 2 screen to
    // channel).
    expect(target?.byExtractor['target-registry']).toEqual({ nodes: 9, edges: 7 })

    const store = openSeamStore(seam)
    try {
      const all = store.listNodes({ limit: 10000 }).nodes
      const ids = new Set(all.map((node) => node.id))
      const mine = all.filter((node) => node.extractor === 'target-registry')
      expect(mine).toHaveLength(9)
      const myEdges = mine.flatMap((node) => store.getEdgesOf(node.id, 'out'))
      expect(myEdges).toHaveLength(7)
      for (const edge of myEdges) {
        expect(ids.has(edge.source)).toBe(true)
        expect(ids.has(edge.target)).toBe(true)
      }
    } finally {
      store.close()
    }
  })

  it('serves its kinds through the store queries the map will use', () => {
    const seam = builtSeam()
    const store = openSeamStore(seam)
    try {
      const ipcChannels = store.listNodes({ repo: 'nexuus-bot', kind: 'IpcChannel' })
      expect(ipcChannels.total).toBe(2)
      expect(ipcChannels.nodes.map((node) => node.id)).toEqual([
        'nexuus-bot:IpcChannel/brief:get',
        'nexuus-bot:IpcChannel/inbox:list',
      ])

      const screens = store.listNodes({ repo: 'nexuus-bot', kind: 'Screen' })
      expect(screens.nodes.map((node) => node.id)).toEqual([
        'nexuus-bot:Screen/desk',
        'nexuus-bot:Screen/inbox',
      ])

      const searched = store.listNodes({ repo: 'nexuus-bot', q: 'brief:get' })
      expect(searched.nodes.map((node) => node.id)).toContain('nexuus-bot:IpcChannel/brief:get')

      // Server-side paging: the total is of the whole filter, the nodes are one window.
      const all = store.listNodes({ repo: 'nexuus-bot' })
      const page = store.listNodes({ repo: 'nexuus-bot', limit: 2, offset: 1 })
      // The tier pass adds one Capability section per target screen
      // (desk and inbox), taking the hand-counted 25 nodes to 27.
      expect(all.total).toBe(27)
      expect(page.total).toBe(27)
      expect(page.nodes).toEqual(all.nodes.slice(1, 3))

      const detail = store.getNodes(['nexuus-bot:IpcChannel/brief:get'])
      expect(detail.map((node) => node.label)).toEqual(['brief:get'])
      expect(
        store
          .getEdgesOf('nexuus-bot:IpcChannel/brief:get')
          .map((edge) => `${edge.source} --${edge.relation}--> ${edge.target}`),
      ).toEqual([
        'nexuus-bot:Action/call/desk.getBrief@src/renderer/src/desk-view.tsx:3 --invokes--> nexuus-bot:IpcChannel/brief:get',
        'nexuus-bot:File/src/shared/ipc-channels.ts --contains--> nexuus-bot:IpcChannel/brief:get',
        'nexuus-bot:IpcChannel/brief:get --handles--> nexuus-bot:Action/handler/brief:get',
        'nexuus-bot:Screen/desk --invokes--> nexuus-bot:IpcChannel/brief:get',
      ])
    } finally {
      store.close()
    }
  })
})
