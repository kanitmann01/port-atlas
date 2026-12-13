import { afterEach, describe, expect, it } from 'vitest'
import { createSeam, type Seam } from '../../cli/seam.test-utils.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { initWorkspace, loadWorkspace, type Workspace } from '../workspace/config.ts'
import { JobRunner } from './runner.ts'

const seams: Seam[] = []
const runners: JobRunner[] = []

afterEach(() => {
  for (const runner of runners.splice(0)) runner.close()
  for (const seam of seams.splice(0)) seam.cleanup()
})

async function workspace(): Promise<Workspace> {
  const seam = createSeam()
  seams.push(seam)
  await initWorkspace({
    root: seam.workspace,
    source: seam.source,
    target: seam.target,
    owner: 'kanitmann01',
  })
  return loadWorkspace(seam.workspace)
}

function runnerOf(
  wk: Workspace,
  runBuild: ConstructorParameters<typeof JobRunner>[0]['runBuild'],
): JobRunner {
  const made = new JobRunner({ workspace: wk, runBuild })
  runners.push(made)
  return made
}

describe('the job runner cancel seam', () => {
  it('hands the handler a signal that aborting the job fires', async () => {
    const wk = await workspace()
    const seen: { signal: AbortSignal | null } = { signal: null }
    const made = runnerOf(wk, (_onProgress, signal) => {
      seen.signal = signal
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ nodes: 1, edges: 2 }), { once: true })
      })
    })
    const job = made.startBuild()
    const cancelled = made.cancel(job.id)
    expect(cancelled?.state).toBe('cancelled')
    expect(cancelled?.endedAt).not.toBeNull()
    expect(seen.signal?.aborted).toBe(true)
    const finished = await made.waitFor(job.id)
    // The handler resolves anyway after the abort: the job still lands
    // cancelled, never succeeded.
    expect(finished.state).toBe('cancelled')
    expect(finished.endedAt).toBe(cancelled?.endedAt)
    expect(finished.error?.code).toBe(ATLAS_CODES.buildCancelled)
  })

  it('lands cancelled when the handler refuses with the cancelled code', async () => {
    const wk = await workspace()
    const made = runnerOf(wk, (_onProgress, signal) => {
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () =>
            reject(
              new AtlasError({
                code: ATLAS_CODES.buildCancelled,
                message: 'The build was cancelled',
                why: 'stopped between steps',
                fix: 'Start the build again when you are ready',
                preserved: 'nothing: there was no previous build',
              }),
            ),
          { once: true },
        )
      })
    })
    const job = made.startBuild()
    made.cancel(job.id)
    const finished = await made.waitFor(job.id)
    expect(finished.state).toBe('cancelled')
    expect(finished.endedAt).not.toBeNull()
    expect(finished.error?.code).toBe(ATLAS_CODES.buildCancelled)
    expect(finished.preserved).toBe('nothing: there was no previous build')
  })

  it('returns a terminal job unchanged from cancel', async () => {
    const wk = await workspace()
    const made = runnerOf(wk, async () => ({ nodes: 3, edges: 4 }))
    const job = made.startBuild()
    const finished = await made.waitFor(job.id)
    expect(finished.state).toBe('succeeded')
    const again = made.cancel(job.id)
    expect(again).toEqual(finished)
  })

  it('returns null from cancel for an unknown job', async () => {
    const wk = await workspace()
    const made = runnerOf(wk, async () => ({ nodes: 0, edges: 0 }))
    expect(made.cancel('no-such-job')).toBeNull()
  })

  it('starts a fresh build after a handler-less build fails, never stuck on it', async () => {
    const wk = await workspace()
    const made = new JobRunner({ workspace: wk })
    runners.push(made)
    const first = made.startBuild()
    expect((await made.waitFor(first.id)).state).toBe('failed')
    const second = made.startBuild()
    expect(second.id).not.toBe(first.id)
    expect((await made.waitFor(second.id)).state).toBe('failed')
    expect(made.active()).toBeNull()
  })

  it('starts no second build beside a cancelled job whose handler is settling', async () => {
    const wk = await workspace()
    const release: { run: ((outcome: { nodes: number; edges: number }) => void) | null } = {
      run: null,
    }
    const made = runnerOf(
      wk,
      (_onProgress, signal) =>
        new Promise((resolve) => {
          release.run = resolve
          signal.addEventListener('abort', () => undefined, { once: true })
        }),
    )
    const job = made.startBuild()
    made.cancel(job.id)
    expect(made.startBuild().id).toBe(job.id)
    release.run?.({ nodes: 1, edges: 1 })
    const finished = await made.waitFor(job.id)
    expect(finished.state).toBe('cancelled')
    const next = made.startBuild()
    expect(next.id).not.toBe(job.id)
    release.run?.({ nodes: 1, edges: 1 })
    await made.waitFor(next.id)
  })
})
