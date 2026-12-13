import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSeam, type Seam } from '../cli/seam.test-utils.ts'
import { EventLog } from '../core/events/log.ts'
import { savePortItem } from '../core/registry/items.ts'
import { initWorkspace, loadWorkspace, type Workspace } from '../core/workspace/config.ts'
import { statusReport } from '../extract/status.ts'
import type { PortItem } from '../shared/contracts.ts'
import { createServerApp, type ServerApp } from './app.ts'

const PORT = 4327
const ORIGIN = `http://127.0.0.1:${PORT}`

interface Fixture {
  seam: Seam
  workspace: Workspace
  server: ServerApp
  cookie: string
}

function item(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
    ...fields,
  }
}

async function boot(): Promise<Fixture> {
  const seam = createSeam()
  await initWorkspace({
    root: seam.workspace,
    source: seam.source,
    target: seam.target,
    owner: 'kanitmann01',
  })
  const workspace = loadWorkspace(seam.workspace)
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: PORT,
    env: seam.env,
    status: () => statusReport(workspace, { env: seam.env }),
  })
  const exchange = await server.app.request(`${ORIGIN}/api/session`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ token: server.session.token }),
  })
  const cookie = (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  return { seam, workspace, server, cookie }
}

async function charts(fixture: Fixture): Promise<Response> {
  return fixture.server.app.request(`${ORIGIN}/api/overview/charts`, {
    headers: { origin: ORIGIN, cookie: fixture.cookie },
  })
}

describe('the overview charts route (ticket #31)', () => {
  let fixture: Fixture

  beforeAll(async () => {
    fixture = await boot()
  }, 120000)

  afterAll(() => {
    fixture?.server.close()
    fixture?.seam.cleanup()
  })

  it('answers empty series for an empty event log', async () => {
    const response = await charts(fixture)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      asOf: null,
      scope: { points: [], total: 0, truncated: false },
      burn: { points: [], total: 0, truncated: false },
      leafTotal: 0,
    })
  })

  it('replays the recorded fixture log over leaf items only', async () => {
    const { registryDir } = fixture.workspace
    savePortItem(registryDir, item({ id: 'F-001' }))
    savePortItem(registryDir, item({ id: 'F-002', parentId: 'F-001' }))
    const log = new EventLog(`${registryDir}/events.jsonl`)
    const day = (n: number): string => `2026-12-${String(n).padStart(2, '0')}T00:00:00.000Z`
    log.append({ kind: 'queue.enqueued', subjectId: 'F-001', actor: 'owner', time: day(1) })
    log.append({ kind: 'board.doneConfirmed', subjectId: 'F-001', actor: 'owner', time: day(2) })
    log.append({ kind: 'board.doneConfirmed', subjectId: 'F-002', actor: 'owner', time: day(3) })
    log.append({
      kind: 'run.finished',
      subjectId: 'run-1',
      actor: 'swarm',
      time: day(4),
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 123 },
    })

    const response = await charts(fixture)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      asOf: string
      leafTotal: number
      scope: { points: unknown[] }
      burn: { points: unknown[] }
    }
    expect(body.asOf).toBe(day(4))
    expect(body.leafTotal).toBe(1)
    // F-001 is a parent and F-002 is its leaf child: only F-002 counts.
    expect(body.scope.points).toEqual([
      {
        at: day(3),
        waiting: 0,
        'in-progress': 0,
        'being-checked': 0,
        blocked: 0,
        done: 1,
        total: 1,
      },
    ])
    expect(body.burn.points).toEqual([{ at: day(4), runId: 'run-1', tokens: 123 }])
  })
})
