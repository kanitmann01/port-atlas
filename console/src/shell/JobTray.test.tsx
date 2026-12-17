// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Job } from '../api/types.ts'
import { JobTray, TRAY_THRESHOLD_MS, trayJob } from './JobTray.tsx'

afterEach(cleanup)

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    name: 'Ontology run',
    type: 'swarm',
    state: 'running',
    startedBy: 'cli',
    done: 1,
    total: 2,
    phase: 'Running ontology:agent-desk:Area/beta',
    runner: 'opencode',
    model: null,
    task: 'ontology',
    parentJobId: null,
    runId: 'run-1',
    createdAt: '2026-12-16T00:00:00.000Z',
    startedAt: '2026-12-16T00:00:00.000Z',
    endedAt: null,
    error: null,
    preserved: null,
    slices: [],
    failedSlices: [],
    ...overrides,
  }
}

describe('the status-line job tray ticket 205', () => {
  it('enters the tray only after the 30-second threshold', () => {
    const started = Date.parse('2026-12-16T00:00:00.000Z')
    expect(TRAY_THRESHOLD_MS).toBe(30_000)
    expect(trayJob(job(), started + 30_000)).toBeNull()
    expect(trayJob(job(), started + 30_001)?.id).toBe('job-1')
    expect(trayJob(job(), started + 29_999)).toBeNull()
  })

  it('never shows a terminal job in the tray and ignores a missing job', () => {
    const now = Date.parse('2026-12-16T01:00:00.000Z')
    expect(trayJob(null, now)).toBeNull()
    for (const state of ['succeeded', 'failed', 'partial', 'cancelled'] as const) {
      expect(trayJob(job({ state }), now)).toBeNull()
    }
    expect(trayJob(job({ state: 'queued' }), now)?.state).toBe('queued')
  })

  it('shows a live swarm run with its phase and done-of-total and opens Runs', () => {
    const onOpenRuns = vi.fn()
    render(
      <JobTray job={job()} now={Date.parse('2026-12-16T00:01:00.000Z')} onOpenRuns={onOpenRuns} />,
    )
    const button = screen.getByRole('button', {
      name: /Ontology run: Running ontology:agent-desk:Area\/beta \(1 of 2\)/,
    })
    expect(button.textContent).toContain('(1 of 2)')
    fireEvent.click(button)
    expect(onOpenRuns).toHaveBeenCalledTimes(1)
  })

  it('stays hidden for a short job', () => {
    const { container } = render(
      <JobTray job={job()} now={Date.parse('2026-12-16T00:00:10.000Z')} onOpenRuns={vi.fn()} />,
    )
    expect(container).toBeEmptyDOMElement()
  })
})
