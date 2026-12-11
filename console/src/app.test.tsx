// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { bootConsole, type ConsoleFixture, renderConsole, seedRunningJob } from './test/harness.tsx'

afterEach(cleanup)

const DESTINATIONS: Array<{ chord: string; label: string }> = [
  { chord: 'o', label: 'Overview' },
  { chord: 'i', label: 'Items' },
  { chord: 'b', label: 'Board' },
  { chord: 'm', label: 'Port map' },
  { chord: 'f', label: 'Flows' },
  { chord: 'c', label: 'Checklist' },
  { chord: 't', label: 'Tickets' },
  { chord: 'r', label: 'Review' },
  { chord: 'n', label: 'Runs' },
]

function pressChord(letter: string): void {
  fireEvent.keyDown(window, { key: 'g' })
  fireEvent.keyDown(window, { key: letter })
}

describe('the console shell', () => {
  let fixture: ConsoleFixture

  beforeAll(async () => {
    fixture = await bootConsole()
  }, 60000)

  afterAll(() => fixture.cleanup())

  it('lists the nine destinations in the rail', () => {
    renderConsole(fixture)
    const rail = screen.getByRole('navigation', { name: 'Port Atlas' })
    const buttons = within(rail).getAllByRole('button')
    expect(buttons).toHaveLength(9)
    for (const { label } of DESTINATIONS) {
      expect(within(rail).getByRole('button', { name: new RegExp(`^${label}`) }), label)
    }
  })

  it('reaches every destination with g then its letter', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    for (const { chord, label } of DESTINATIONS) {
      pressChord(chord)
      expect(await screen.findByRole('heading', { level: 1, name: label }), chord).toBeVisible()
    }
  })

  it('shows one primary action in each first-run state, disabled with a reason when unbuilt', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    const cases: Array<{ chord: string; action: string; enabled: boolean }> = [
      { chord: 'o', action: 'Build the graph', enabled: true },
      { chord: 'i', action: 'Mine features', enabled: false },
      { chord: 'b', action: 'Mine features', enabled: false },
      { chord: 'm', action: 'Build the graph', enabled: true },
      { chord: 'f', action: 'Build the graph', enabled: true },
      { chord: 'c', action: 'Add an entry', enabled: false },
      { chord: 't', action: 'Sync GitHub', enabled: false },
      { chord: 'r', action: 'Build the graph', enabled: true },
      { chord: 'n', action: 'Build the graph', enabled: true },
    ]
    for (const { chord, action, enabled } of cases) {
      pressChord(chord)
      const main = screen.getByRole('main')
      const buttons = await within(main).findAllByRole('button')
      expect(buttons, chord).toHaveLength(1)
      expect(buttons[0], chord).toHaveAccessibleName(action)
      if (enabled) expect(buttons[0], chord).toBeEnabled()
      else {
        expect(buttons[0], chord).toBeDisabled()
        const describedBy = buttons[0]?.getAttribute('aria-describedby')
        expect(describedBy, chord).toBeTruthy()
        expect(document.getElementById(describedBy ?? '')?.textContent, chord).toMatch(
          /not built yet/,
        )
      }
    }
  })

  it('opens the palette from its trigger and from Ctrl K, listing the nine destinations only', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    fireEvent.click(screen.getByRole('button', { name: /Go to/ }))
    let dialog = screen.getByRole('dialog', { name: 'Go to a destination' })
    expect(within(dialog).getAllByRole('option')).toHaveLength(9)
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'runs' } })
    await waitFor(() => expect(within(dialog).getAllByRole('option')).toHaveLength(1))
    expect(within(dialog).getByRole('option')).toHaveAccessibleName(/Runs/)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    dialog = screen.getByRole('dialog', { name: 'Go to a destination' })
    expect(within(dialog).getAllByRole('option')).toHaveLength(9)
    expect(within(dialog).queryByText(/Rebuild graph/)).toBeNull()
  })

  it('reads No sync yet in the top bar', async () => {
    renderConsole(fixture)
    expect(await screen.findByText('No sync yet')).toBeVisible()
  })

  it('opens the key help on ? and closes it on Escape', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    fireEvent.keyDown(window, { key: '?' })
    const dialog = screen.getByRole('dialog', { name: 'Keyboard' })
    expect(within(dialog).getByText('g then a letter')).toBeVisible()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('moves focus into the help overlay, keeps it there and returns it on close', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    const trigger = screen.getByRole('button', { name: /Keys/ })
    trigger.focus()
    fireEvent.keyDown(window, { key: '?' })
    const dialog = screen.getByRole('dialog', { name: 'Keyboard' })
    const close = within(dialog).getByRole('button', { name: 'Close keyboard help' })
    await waitFor(() => expect(document.activeElement).toBe(close))

    fireEvent.keyDown(close, { key: 'Tab' })
    expect(document.activeElement).toBe(close)
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(close)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('switches the three density tiers and remembers one per view', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    const density = screen.getByLabelText('Density')
    const main = screen.getByRole('main')

    fireEvent.change(density, { target: { value: 'compact' } })
    expect(main).toHaveAttribute('data-density', 'compact')
    pressChord('i')
    await screen.findByRole('heading', { level: 1, name: 'Items' })
    expect(screen.getByRole('main')).not.toHaveAttribute('data-density')
    pressChord('o')
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    expect(screen.getByRole('main')).toHaveAttribute('data-density', 'compact')

    fireEvent.change(screen.getByLabelText('Density'), { target: { value: 'comfortable' } })
    expect(screen.getByRole('main')).toHaveAttribute('data-density', 'comfortable')
    fireEvent.change(screen.getByLabelText('Density'), { target: { value: 'default' } })
    expect(screen.getByRole('main')).not.toHaveAttribute('data-density')
  })

  it('shows a job older than 30 seconds in the status-line tray, leading to Runs', async () => {
    const own = await bootConsole()
    try {
      seedRunningJob(own.workspace, new Date(Date.now() - 40_000))
      renderConsole(own)
      const tray = await screen.findByRole('button', { name: /Build graph: Extracting agent-desk/ })
      fireEvent.click(tray)
      expect(await screen.findByRole('heading', { level: 1, name: 'Runs' })).toBeVisible()
      expect(screen.getByRole('main')).toHaveTextContent('No runs yet')
    } finally {
      own.cleanup()
    }
  })
})
