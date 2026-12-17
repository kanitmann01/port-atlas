import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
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
      expect(cancelled?.slices[1]).toMatchObject({
        state: 'skipped',
        phase: 'Skipped',
        errorCode: 'ATLAS_RUN_CANCELLED',
        reason: 'not started: run cancelled',
        finishedAt: '2026-12-16T00:00:02.000Z',
      })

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
      expect(late?.slices.map((entry) => entry.state)).toEqual(['failed', 'skipped'])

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

  it('skips rows that became terminal between the interruption read and write', () => {
    const store = open()
    try {
      const succeeded = store.createSwarmJob(
        { name: 'One', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Starting 2 slices',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [slice(0, 'a', 'running'), slice(1, 'b', 'pending')],
        },
      )
      const cancelled = store.createSwarmJob(
        { name: 'Two', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Starting 1 slice',
          total: 1,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [slice(0, 'c', 'running')],
        },
      )
      const stillRunning = store.createSwarmJob(
        { name: 'Three', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Starting 2 slices',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [slice(0, 'd', 'running'), slice(1, 'e', 'pending')],
        },
      )
      const changed = store.interruptUnfinished({
        beforeUpdate: (job) => {
          if (job.name === 'One') {
            store.update(job.id, {
              state: 'succeeded',
              done: 2,
              total: 2,
              phase: 'Run succeeded',
              endedAt: '2026-12-16T00:00:05.000Z',
              slices: [
                { ...slice(0, 'a'), state: 'succeeded', phase: 'Succeeded' },
                { ...slice(1, 'b'), state: 'succeeded', phase: 'Succeeded' },
              ],
            })
          } else if (job.name === 'Two') {
            store.cancel(job.id, {
              phase: 'Cancelled',
              error: { code: 'ATLAS_RUN_CANCELLED', message: 'The run was cancelled' },
              preserved: 'completed slices stay in the slice cache',
              endedAt: '2026-12-16T00:00:06.000Z',
              sliceErrorCode: 'ATLAS_RUN_CANCELLED',
            })
          }
        },
      })
      expect(changed.map((job) => job.id)).toEqual([stillRunning.id])
      expect(store.get(succeeded.id)).toMatchObject({
        state: 'succeeded',
        done: 2,
        total: 2,
        phase: 'Run succeeded',
        endedAt: '2026-12-16T00:00:05.000Z',
        error: null,
        failedSlices: [],
      })
      expect(store.get(succeeded.id)?.slices.map((entry) => entry.state)).toEqual([
        'succeeded',
        'succeeded',
      ])
      expect(store.get(cancelled.id)).toMatchObject({
        state: 'cancelled',
        phase: 'Cancelled',
        endedAt: '2026-12-16T00:00:06.000Z',
        error: { code: 'ATLAS_RUN_CANCELLED' },
      })
      expect(store.get(cancelled.id)?.slices[0]).toMatchObject({
        state: 'failed',
        phase: 'Cancelled',
        reason: 'cancelled',
      })
      expect(store.get(stillRunning.id)).toMatchObject({
        state: 'failed',
        error: { code: 'interrupted' },
        failedSlices: ['d'],
      })
      expect(store.get(stillRunning.id)?.slices.map((entry) => entry.state)).toEqual([
        'failed',
        'pending',
      ])
    } finally {
      store.close()
    }
  })

  it('keeps a terminal snapshot from another connection and rejects late finishes after interruption', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-job-interrupt-'))
    const path = join(dir, 'graph.db')
    const connectionA = new JobStore(path)
    const connectionB = new JobStore(path)
    try {
      const succeeded = connectionA.createSwarmJob(
        { name: 'Succeeded run', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Starting 1 slice',
          total: 1,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [slice(0, 'a', 'running')],
        },
      )
      const finished = connectionA.finishSwarmJob(succeeded.id, {
        state: 'succeeded',
        done: 1,
        total: 1,
        phase: 'Run succeeded',
        endedAt: '2026-12-16T00:00:05.000Z',
        error: null,
        preserved: null,
        slices: [{ ...slice(0, 'a'), state: 'succeeded', phase: 'Succeeded' }],
      })
      const cancelled = connectionA.createSwarmJob(
        { name: 'Cancelled run', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Starting 2 slices',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [slice(0, 'b', 'running'), slice(1, 'c', 'pending')],
        },
      )
      const cancelledRecord = connectionA.cancel(cancelled.id, {
        phase: 'Cancelled',
        error: { code: 'ATLAS_RUN_CANCELLED', message: 'The run was cancelled' },
        preserved: 'completed slices stay in the slice cache',
        endedAt: '2026-12-16T00:00:06.000Z',
        sliceErrorCode: 'ATLAS_RUN_CANCELLED',
      })
      const unfinished = connectionA.createSwarmJob(
        { name: 'Unfinished run', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Starting 2 slices',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [slice(0, 'd', 'running'), slice(1, 'e', 'pending')],
        },
      )
      const changed = connectionB.interruptUnfinished()
      expect(changed.map((job) => job.id)).toEqual([unfinished.id])
      expect(connectionB.get(succeeded.id)).toEqual(finished)
      expect(connectionB.get(cancelled.id)).toEqual(cancelledRecord)
      const lateFinish = connectionA.finishSwarmJob(unfinished.id, {
        state: 'succeeded',
        done: 2,
        total: 2,
        phase: 'Run succeeded',
        endedAt: '2026-12-16T00:00:09.000Z',
        error: null,
        preserved: null,
        slices: [
          { ...slice(0, 'd'), state: 'succeeded', phase: 'Succeeded' },
          { ...slice(1, 'e'), state: 'succeeded', phase: 'Succeeded' },
        ],
      })
      expect(lateFinish.state).toBe('failed')
      expect(lateFinish.error?.code).toBe('interrupted')
      expect(lateFinish.slices.map((entry) => entry.state)).toEqual(['failed', 'pending'])
      expect(connectionA.get(unfinished.id)).toEqual(lateFinish)
    } finally {
      connectionA.close()
      connectionB.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    }
  })

  it('reads corrupt stored slices and error text without breaking the job list', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-job-corrupt-'))
    const path = join(dir, 'graph.db')
    const store = new JobStore(path)
    const job = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
    store.close()
    const raw = new Database(path)
    try {
      raw
        .prepare('UPDATE jobs SET slices = ?, failed_slices = ?, error = ? WHERE id = ?')
        .run('not json', '{"bad":true}', 'not json', job.id)
    } finally {
      raw.close()
    }
    const reopened = new JobStore(path)
    try {
      const read = reopened.get(job.id)
      expect(read?.slices).toEqual([])
      expect(read?.failedSlices).toEqual([])
      expect(read?.error).toEqual({
        code: 'ATLAS_INTERNAL',
        message: 'The stored job error is unreadable',
      })
      expect(reopened.list()).toHaveLength(1)
    } finally {
      reopened.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    }
  })
})

describe('job retry provenance', () => {
  it('records parent, run id and task, and refuses non-retryable, active and duplicate jobs atomically', () => {
    const store = open()
    try {
      const original = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          task: 'ontology',
          runId: 'run-original',
        },
        {
          phase: 'Starting 2 slices',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [slice(0, 'a', 'succeeded'), slice(1, 'b', 'failed')],
        },
      )
      store.finishSwarmJob(original.id, {
        state: 'partial',
        done: 1,
        total: 2,
        phase: 'Run partial',
        endedAt: '2026-12-16T00:00:05.000Z',
        error: { code: 'ATLAS_RUN_PARTIAL', message: '1 failed' },
        preserved: 'kept',
        slices: original.slices,
      })
      const originalBefore = store.get(original.id)
      expect(originalBefore).toMatchObject({
        task: 'ontology',
        runId: 'run-original',
        parentJobId: null,
        state: 'partial',
      })

      const retry = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          task: 'ontology',
          parentJobId: original.id,
          runId: 'run-retry',
        },
        {
          phase: 'Starting 2 slices',
          total: 2,
          startedAt: '2026-12-16T00:00:06.000Z',
          slices: [slice(0, 'a'), slice(1, 'b')],
        },
      )
      expect(retry).toMatchObject({
        task: 'ontology',
        runId: 'run-retry',
        parentJobId: original.id,
        state: 'running',
      })
      expect(store.get(original.id)).toEqual(originalBefore)

      const retryInput = (parentJobId: string, slices: JobSlice[]) => ({
        job: {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          task: 'ontology',
          parentJobId,
        },
        start: {
          phase: 'Starting slices',
          total: slices.length,
          startedAt: '2026-12-16T00:00:07.000Z',
          slices,
        },
      })
      const duplicate = retryInput(original.id, [slice(0, 'a'), slice(1, 'b')])
      expect(() => store.createSwarmJob(duplicate.job, duplicate.start)).toThrow(
        expect.objectContaining({ code: 'ATLAS_JOB_RETRY_IN_PROGRESS' }),
      )
      expect(store.get(original.id)).toEqual(originalBefore)
      expect(store.list()).toHaveLength(2)

      const active = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          task: 'ontology',
        },
        {
          phase: 'Starting 1 slice',
          total: 1,
          startedAt: '2026-12-16T00:00:08.000Z',
          slices: [slice(0, 'c')],
        },
      )
      const activeRetry = retryInput(active.id, [slice(0, 'c')])
      expect(() => store.createSwarmJob(activeRetry.job, activeRetry.start)).toThrow(
        expect.objectContaining({ code: 'ATLAS_JOB_RETRY_ACTIVE' }),
      )

      const succeededSlices = [slice(0, 'd', 'succeeded'), slice(1, 'e', 'cached')]
      const succeeded = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          task: 'ontology',
        },
        {
          phase: 'Starting 2 slices',
          total: 2,
          startedAt: '2026-12-16T00:00:10.000Z',
          slices: succeededSlices,
        },
      )
      store.finishSwarmJob(succeeded.id, {
        state: 'succeeded',
        done: 2,
        total: 2,
        phase: 'Run succeeded',
        endedAt: '2026-12-16T00:00:11.000Z',
        error: null,
        preserved: null,
        slices: succeededSlices,
      })
      const succeededRetry = retryInput(succeeded.id, succeededSlices)
      expect(() => store.createSwarmJob(succeededRetry.job, succeededRetry.start)).toThrow(
        expect.objectContaining({ code: 'ATLAS_JOB_NOT_RETRYABLE' }),
      )

      const build = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
      store.update(build.id, { state: 'failed' })
      const buildRetry = retryInput(build.id, [slice(0, 'f')])
      expect(() => store.createSwarmJob(buildRetry.job, buildRetry.start)).toThrow(
        expect.objectContaining({ code: 'ATLAS_JOB_NOT_RETRYABLE' }),
      )
      const count = store.list().length
      const missingRetry = retryInput('no-such-job', [slice(0, 'g')])
      expect(() => store.createSwarmJob(missingRetry.job, missingRetry.start)).toThrow(
        expect.objectContaining({ code: 'ATLAS_JOB_NOT_FOUND' }),
      )
      expect(store.list()).toHaveLength(count)
    } finally {
      store.close()
    }
  })

  it('opens read-only without migrating or writing, reading old rows with null provenance', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-job-readonly-'))
    const path = join(dir, 'graph.db')
    try {
      const raw = new Database(path)
      try {
        raw.exec(`
          CREATE TABLE schema_migrations (
            version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL
          );
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (10, 'job slice state', '2026-12-16T00:00:00.000Z');
          CREATE TABLE jobs (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, state TEXT NOT NULL,
            started_by TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, total INTEGER,
            phase TEXT, created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT,
            error TEXT, preserved TEXT, runner TEXT, model TEXT, slices TEXT, failed_slices TEXT
          );
          INSERT INTO jobs (id, name, type, state, started_by, done, created_at)
          VALUES ('old-job', 'Old build', 'build', 'succeeded', 'command', 1, '2026-12-01T00:00:00.000Z');
        `)
      } finally {
        raw.close()
      }
      const readonly = new JobStore(path, { readonly: true })
      try {
        expect(readonly.get('old-job')).toMatchObject({
          id: 'old-job',
          task: null,
          parentJobId: null,
          runId: null,
        })
      } finally {
        readonly.close()
      }
      const after = new Database(path)
      try {
        expect(
          after.prepare('SELECT version FROM schema_migrations WHERE version = 11').get(),
        ).toBeUndefined()
      } finally {
        after.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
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
