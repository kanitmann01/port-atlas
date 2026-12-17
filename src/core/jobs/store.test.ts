import { describe, expect, it } from 'vitest'
import { type JobSlice, JobStore } from './store.ts'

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

  it('creates a live swarm job atomically and canonicalizes its slice order', () => {
    const store = open()
    try {
      const first = slice(1, 'ontology:agent-desk:Area/beta')
      const second = slice(0, 'ontology:agent-desk:Area/alpha')
      const job = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          model: 'test-model',
        },
        {
          phase: 'Starting 2 slices',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [first, second],
        },
      )
      expect(job).toMatchObject({
        state: 'running',
        phase: 'Starting 2 slices',
        runner: 'opencode',
        model: 'test-model',
        done: 0,
        total: 2,
        startedAt: '2026-12-16T00:00:00.000Z',
        endedAt: null,
        error: null,
        preserved: null,
        failedSlices: [],
      })
      expect(job.slices.map((entry) => entry.key)).toEqual([
        'ontology:agent-desk:Area/alpha',
        'ontology:agent-desk:Area/beta',
      ])
      expect(job.slices.map((entry) => entry.index)).toEqual([0, 1])
      expect(store.active()?.id).toBe(job.id)
    } finally {
      store.close()
    }
  })

  it('guards live progress against a cancel that landed first and keeps the cancelled landing', () => {
    const store = open()
    try {
      const initial = [slice(0, 'a'), slice(1, 'b')]
      const job = store.createSwarmJob(
        { name: 'Ontology run', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Starting 2 slices',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: initial,
        },
      )
      const progressed = store.updateSwarmProgress(job.id, {
        phase: 'Running a',
        done: 0,
        total: 2,
        slices: [
          {
            ...(initial[0] as JobSlice),
            state: 'running',
            phase: 'Running',
            attempts: 1,
            startedAt: '2026-12-16T00:00:01.000Z',
          },
          initial[1] as JobSlice,
        ],
      })
      expect(progressed?.slices[0]?.state).toBe('running')
      expect(progressed?.phase).toBe('Running a')

      const cancelled = store.cancel(job.id, {
        phase: 'Cancelled',
        error: { code: 'ATLAS_RUN_CANCELLED', message: 'The run was cancelled' },
        preserved: 'completed slices stay in the slice cache',
        endedAt: '2026-12-16T00:00:02.000Z',
        sliceErrorCode: 'ATLAS_RUN_CANCELLED',
      })
      expect(cancelled).toMatchObject({
        state: 'cancelled',
        phase: 'Cancelled',
        endedAt: '2026-12-16T00:00:02.000Z',
        error: { code: 'ATLAS_RUN_CANCELLED' },
        preserved: 'completed slices stay in the slice cache',
        failedSlices: ['a'],
      })
      expect(cancelled?.slices[0]).toMatchObject({
        state: 'failed',
        phase: 'Cancelled',
        errorCode: 'ATLAS_RUN_CANCELLED',
        reason: 'cancelled',
        finishedAt: '2026-12-16T00:00:02.000Z',
        durationMs: 1000,
      })
      expect(cancelled?.slices[1]?.state).toBe('pending')

      // A late progress write cannot reopen or overwrite the cancelled record.
      const late = store.updateSwarmProgress(job.id, {
        phase: 'Running b',
        done: 1,
        total: 2,
        slices: [
          { ...(initial[0] as JobSlice), state: 'succeeded', phase: 'Succeeded' },
          { ...(initial[1] as JobSlice), state: 'running', phase: 'Running', attempts: 1 },
        ],
      })
      expect(late?.state).toBe('cancelled')
      expect(late?.phase).toBe('Cancelled')
      expect(late?.slices.map((entry) => entry.state)).toEqual(['failed', 'pending'])

      // The settled CLI snapshot updates progress and slices but keeps cancel's
      // state, error and preserved note.
      const finished = store.finishSwarmJob(job.id, {
        state: 'cancelled',
        done: 0,
        total: 2,
        phase: 'Run cancelled',
        endedAt: '2026-12-16T00:00:03.000Z',
        error: { code: 'ATLAS_RUN_CANCELLED', message: 'The run was cancelled' },
        preserved: 'result preserved note',
        slices: [
          { ...(cancelled?.slices[0] as JobSlice) },
          {
            ...(initial[1] as JobSlice),
            state: 'skipped',
            phase: 'Skipped',
            reason: 'not started',
          },
        ],
      })
      expect(finished).toMatchObject({
        state: 'cancelled',
        phase: 'Cancelled',
        done: 0,
        total: 2,
        endedAt: '2026-12-16T00:00:02.000Z',
        error: { code: 'ATLAS_RUN_CANCELLED', message: 'The run was cancelled' },
        preserved: 'completed slices stay in the slice cache',
        failedSlices: ['a'],
      })
      expect(finished.slices.map((entry) => entry.state)).toEqual(['failed', 'skipped'])
      expect(finished.slices[1]?.reason).toBe('not started')
    } finally {
      store.close()
    }
  })

  it('lands a partial swarm finish and interrupts running slices while keeping the rest', () => {
    const store = open()
    try {
      const initial = [
        slice(0, 'a', 'succeeded'),
        slice(1, 'b', 'failed'),
        slice(2, 'c', 'cached'),
        slice(3, 'd', 'running'),
        slice(4, 'e', 'pending'),
      ]
      const partial = store.createSwarmJob(
        { name: 'Ontology run', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Starting 5 slices',
          total: 5,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: initial,
        },
      )
      const finished = store.finishSwarmJob(partial.id, {
        state: 'partial',
        done: 2,
        total: 5,
        phase: 'Run partial',
        endedAt: '2026-12-16T00:00:09.000Z',
        error: { code: 'ATLAS_RUN_PARTIAL', message: '2 failed' },
        preserved: 'kept',
        slices: initial,
      })
      expect(finished).toMatchObject({
        state: 'partial',
        done: 2,
        total: 5,
        phase: 'Run partial',
        error: { code: 'ATLAS_RUN_PARTIAL' },
        preserved: 'kept',
        endedAt: '2026-12-16T00:00:09.000Z',
        failedSlices: ['b'],
      })
      expect(store.active()).toBeNull()

      const running = store.createSwarmJob(
        { name: 'Mapping run', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Starting 5 slices',
          total: 5,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: initial,
        },
      )
      const interrupted = store.interruptUnfinished()
      expect(interrupted.map((job) => job.id)).toEqual([running.id])
      const after = store.get(running.id)
      expect(after).toMatchObject({
        state: 'failed',
        error: { code: 'interrupted' },
        failedSlices: ['b', 'd'],
      })
      expect(after?.slices.map((entry) => entry.state)).toEqual([
        'succeeded',
        'failed',
        'cached',
        'failed',
        'pending',
      ])
      expect(after?.slices[3]).toMatchObject({
        state: 'failed',
        phase: 'Interrupted',
        errorCode: 'interrupted',
        reason: 'The server stopped while this job was unfinished',
      })
      expect(after?.slices[4]).toEqual(initial[4])
      expect(store.get(partial.id)?.state).toBe('partial')
    } finally {
      store.close()
    }
  })
})

function slice(index: number, key: string, state: JobSlice['state'] = 'pending'): JobSlice {
  return {
    key,
    index,
    title: key,
    phase: state === 'pending' ? 'Waiting' : state,
    state,
    itemId: null,
    module: null,
    targetFiles: [],
    attempts: 0,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    errorCode: null,
    reason: null,
    proposalId: null,
    originRunId: null,
  }
}
