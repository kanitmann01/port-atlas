import { describe, expect, it } from 'vitest'
import { JobStore } from './store.ts'

function open(): JobStore {
  return new JobStore(':memory:')
}

describe('the job store', () => {
  it('creates a queued job with the fields the Job record carries', () => {
    const store = open()
    try {
      const job = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
      expect(job).toMatchObject({
        name: 'Build graph',
        type: 'build',
        state: 'queued',
        startedBy: 'console',
        done: 0,
        total: null,
        phase: null,
        startedAt: null,
        endedAt: null,
        error: null,
        preserved: null,
      })
      expect(job.id).not.toBe('')
      expect(store.get(job.id)).toEqual(job)
    } finally {
      store.close()
    }
  })

  it('records progress with a real total and a terminal outcome', () => {
    const store = open()
    try {
      const job = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
      store.update(job.id, {
        state: 'running',
        phase: 'Extracting agent-desk',
        done: 3,
        total: 6,
        startedAt: '2026-12-10T10:00:00.000Z',
      })
      const done = store.update(job.id, {
        state: 'succeeded',
        phase: 'Built the graph',
        done: 6,
        endedAt: '2026-12-10T10:00:09.000Z',
      })
      expect(done).toMatchObject({
        state: 'succeeded',
        done: 6,
        total: 6,
        phase: 'Built the graph',
        endedAt: '2026-12-10T10:00:09.000Z',
      })
    } finally {
      store.close()
    }
  })

  it('answers the active job only while one is queued or running', () => {
    const store = open()
    try {
      expect(store.active()).toBeNull()
      const first = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
      expect(store.active()?.id).toBe(first.id)
      store.update(first.id, { state: 'failed', endedAt: '2026-12-10T10:00:09.000Z' })
      expect(store.active()).toBeNull()
    } finally {
      store.close()
    }
  })

  it('interrupts jobs left queued or running by an earlier process', () => {
    const store = open()
    try {
      const queued = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
      const running = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
      store.update(running.id, { state: 'running', startedAt: '2026-12-10T10:00:00.000Z' })
      const finished = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
      store.update(finished.id, { state: 'succeeded', endedAt: '2026-12-10T10:00:09.000Z' })

      const interrupted = store.interruptUnfinished()

      expect(interrupted.map((job) => job.id).sort()).toEqual([queued.id, running.id].sort())
      for (const id of [queued.id, running.id]) {
        const job = store.get(id)
        expect(job?.state).toBe('failed')
        expect(job?.error?.code).toBe('interrupted')
        expect(job?.preserved).toMatch(/previous build is still current/i)
        expect(job?.endedAt).not.toBeNull()
      }
      expect(store.get(finished.id)?.state).toBe('succeeded')
      expect(store.get(finished.id)?.error).toBeNull()
    } finally {
      store.close()
    }
  })

  it('refuses to update a job that does not exist', () => {
    const store = open()
    try {
      expect(() => store.update('missing', { state: 'running' })).toThrow(/missing/)
    } finally {
      store.close()
    }
  })
})
