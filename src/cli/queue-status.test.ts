import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { enqueueItem } from '../core/queue/store.ts'
import { REGISTRY_DIR } from '../core/workspace/config.ts'
import { createSeam, parseJson, runInProcess, type Seam } from './seam.test-utils.ts'

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

const ISO = '2026-12-13T00:00:00.000Z'

function writeItem(s: Seam, id: string, dependsOn?: string[]): void {
  const dir = join(s.workspace, REGISTRY_DIR, 'items')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({
      schemaVersion: 1,
      id,
      title: `Item ${id}`,
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: [`agent-desk:File/${id}.py`],
      links: [],
      tickets: [],
      criteria: {
        revision: 1,
        entries: [
          {
            id: 'zoom-check',
            tier: 'tier2',
            currentBehaviour: 'old zoom',
            expectedBehaviour: 'new zoom',
            evidence: ['agent-desk:File/zoom.py'],
          },
        ],
        advisorNotes: [],
        approval: { revision: 1, by: 'owner', at: ISO },
      },
      ...(dependsOn === undefined ? {} : { dependsOn }),
    }),
  )
}

interface QueueStatusJson {
  queue: {
    entries: Array<{ itemId: string; state: string; ready: boolean }>
    concurrencyLimit: number
    activeAssignments: number
  }
}

describe('atlas status prints the queue (ticket #71)', { timeout: 30_000 }, () => {
  it('shows queued entries in dependency order with readiness, in JSON and text', async () => {
    const s = seam()
    const init = await runInProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--owner',
      'acme',
      '--json',
    ])
    expect(init.code, init.stderr).toBe(0)
    writeItem(s, 'F-001')
    writeItem(s, 'F-002', ['F-001'])
    const registryDir = join(s.workspace, REGISTRY_DIR)
    enqueueItem({ registryDir, itemId: 'F-002' })
    enqueueItem({ registryDir, itemId: 'F-001' })

    const json = await runInProcess(s, ['status', '--json'])
    expect(json.code, json.stderr).toBe(0)
    const report = parseJson<QueueStatusJson>(json)
    expect(report.queue.entries.map((entry) => entry.itemId)).toEqual(['F-001', 'F-002'])
    expect(report.queue.entries[0]).toMatchObject({ ready: true })
    expect(report.queue.entries[1]).toMatchObject({ ready: false })
    expect(report.queue.concurrencyLimit).toBe(1)
    expect(report.queue.activeAssignments).toBe(0)

    const text = await runInProcess(s, ['status'])
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain('queue      F-001 waiting')
    expect(text.stdout).toContain('F-002 waiting')
    expect(text.stdout).toContain('not ready')
    expect(text.stdout).toContain('dependency F-001 is not done')
  })
})
