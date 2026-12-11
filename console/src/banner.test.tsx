// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { rmSync } from 'node:fs'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { act } from 'react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { git } from '../../src/testing/workspace-fixture.ts'
import { bootConsole, type ConsoleFixture, renderConsole } from './test/harness.tsx'

afterEach(cleanup)

describe('the stale banner', () => {
  let fixture: ConsoleFixture

  beforeAll(async () => {
    fixture = await bootConsole({ build: true, stale: true })
  }, 60000)

  afterAll(() => fixture.cleanup())

  it('names the built and current commit on every screen', async () => {
    renderConsole(fixture)
    const banner = await screen.findByRole('region', { name: 'Stale graph' })
    const built = git(fixture.seam.source, 'rev-parse', 'HEAD~1').slice(0, 7)
    const current = git(fixture.seam.source, 'rev-parse', 'HEAD').slice(0, 7)
    expect(within(banner).getByText(`agent-desk built ${built}, now ${current}`)).toBeVisible()

    fireEvent.keyDown(window, { key: 'g' })
    fireEvent.keyDown(window, { key: 'i' })
    expect(await screen.findByRole('heading', { level: 1, name: 'Items' })).toBeVisible()
    expect(screen.getByRole('region', { name: 'Stale graph' })).toBeVisible()
  })
})

describe('rebuilding from the banner', () => {
  afterEach(cleanup)

  it('shows the pending dot and phase, then clears when the graph is fresh', async () => {
    const own = await bootConsole({ build: true, stale: true })
    try {
      renderConsole(own)
      const banner = await screen.findByRole('region', { name: 'Stale graph' })
      fireEvent.click(within(banner).getByRole('button', { name: 'Rebuild graph' }))

      // Give the started job one act turn: the dot is the running state.
      await act(async () => {
        await new Promise((resolveWait) => setTimeout(resolveWait, 100))
      })
      expect(screen.getByTestId('pending-dot')).toBeInTheDocument()
      expect(screen.getByText(/Building the graph:/)).toBeVisible()
      expect(screen.queryByRole('button', { name: 'Rebuild graph' })).toBeNull()

      await waitFor(
        () => expect(screen.queryByRole('region', { name: 'Stale graph' })).toBeNull(),
        { timeout: 20000 },
      )
    } finally {
      await new Promise((resolveWait) => setTimeout(resolveWait, 200))
      own.cleanup()
    }
  }, 60000)

  it('shows the inline error with Retry loading when the build fails', async () => {
    const own = await bootConsole({ build: true, stale: true })
    try {
      rmSync(own.seam.source, { recursive: true, force: true })
      renderConsole(own)
      const banner = await screen.findByRole('region', { name: 'Stale graph' })
      fireEvent.click(within(banner).getByRole('button', { name: 'Rebuild graph' }))

      expect(await screen.findByText('The build failed')).toBeVisible()
      expect(screen.getByText('ATLAS_REPO_MISSING')).toBeVisible()
      expect(screen.getByText(/The source repository agent-desk is missing/)).toBeVisible()
      expect(screen.getByRole('button', { name: 'Retry loading' })).toBeVisible()
      expect(screen.getByText(/Preserved:/)).toBeVisible()
    } finally {
      await new Promise((resolveWait) => setTimeout(resolveWait, 200))
      own.cleanup()
    }
  }, 60000)
})
