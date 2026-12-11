// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FirstRunEmptyState } from './FirstRunEmptyState.tsx'

afterEach(cleanup)

describe('FirstRunEmptyState', () => {
  it('default: says what goes here and offers exactly one action', () => {
    const onBuild = vi.fn()
    render(
      <FirstRunEmptyState
        title="No port data yet"
        description="Build the graph from both repositories to see how far the port is."
        action={{ label: 'Build the graph', onClick: onBuild }}
      />,
    )
    expect(screen.getByRole('heading', { name: 'No port data yet' })).toBeVisible()
    expect(screen.getByText(/Build the graph from both repositories/)).toBeVisible()
    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(1)
    fireEvent.click(buttons[0] as HTMLElement)
    expect(onBuild).toHaveBeenCalledTimes(1)
  })

  it('disabled: an action that cannot run yet stays disabled and explains itself', () => {
    render(
      <FirstRunEmptyState
        title="No port items yet"
        description="Items appear after feature mining."
        action={{
          label: 'Mine features',
          disabled: true,
          reason: 'Feature mining needs the swarm runner, which is not built yet.',
        }}
      />,
    )
    const button = screen.getByRole('button', { name: 'Mine features' })
    expect(button).toBeDisabled()
    const describedBy = button.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy ?? '')?.textContent).toMatch(/not built yet/)
  })

  it('default: leaves room for the running job under the explanation', () => {
    render(
      <FirstRunEmptyState
        title="No graph yet"
        description="Build the graph, then browse here."
        action={{ label: 'Build the graph', onClick: () => {} }}
        job={<p role="status">Building the graph: extracting</p>}
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Building the graph: extracting')
  })

  it('default: puts the build sentence above the explanation', () => {
    render(
      <FirstRunEmptyState
        title="The graph is built"
        sentence="The graph is built from agent-desk at abc1234."
        description="The overview numbers arrive with the tracker."
      />,
    )
    const sentence = screen.getByText(/built from agent-desk/)
    const description = screen.getByText(/overview numbers/)
    expect(sentence.compareDocumentPosition(description)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
  })

  it('default: renders no action at all when the state has none to offer', () => {
    render(<FirstRunEmptyState title="No runs yet" description="A run starts on a build." />)
    expect(screen.queryByRole('button')).toBeNull()
  })
})
