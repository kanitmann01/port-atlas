import { describe, expect, it } from 'vitest'
import { resolveKey } from './keys.ts'

const base = { chordPending: false, typing: false, overlayOpen: false }

describe('the key model', () => {
  it('resolves g then a letter to each destination', () => {
    expect(resolveKey({ key: 'g' }, base)).toEqual({ type: 'chord' })
    const chords: Array<[string, string]> = [
      ['o', 'overview'],
      ['i', 'items'],
      ['b', 'board'],
      ['m', 'map'],
      ['f', 'flows'],
      ['c', 'checklist'],
      ['t', 'tickets'],
      ['r', 'review'],
      ['n', 'runs'],
    ]
    for (const [letter, destination] of chords) {
      expect(resolveKey({ key: letter }, { ...base, chordPending: true }), letter).toEqual({
        type: 'navigate',
        destination,
      })
    }
  })

  it('matches chord letters case-insensitively and ignores non-chord letters', () => {
    expect(resolveKey({ key: 'M' }, { ...base, chordPending: true })).toEqual({
      type: 'navigate',
      destination: 'map',
    })
    expect(resolveKey({ key: 'z' }, { ...base, chordPending: true })).toEqual({ type: 'none' })
  })

  it('does not treat a chord letter as a plain key', () => {
    expect(resolveKey({ key: 'j' }, base)).toEqual({ type: 'move', delta: 1 })
    expect(resolveKey({ key: 'k' }, base)).toEqual({ type: 'move', delta: -1 })
    expect(resolveKey({ key: 'ArrowDown' }, base)).toEqual({ type: 'move', delta: 1 })
    expect(resolveKey({ key: 'ArrowUp' }, base)).toEqual({ type: 'move', delta: -1 })
  })

  it('maps Space to peek, Enter to open, ? to help', () => {
    expect(resolveKey({ key: ' ' }, base)).toEqual({ type: 'peek' })
    expect(resolveKey({ key: 'Enter' }, base)).toEqual({ type: 'open' })
    expect(resolveKey({ key: '?' }, base)).toEqual({ type: 'help' })
  })

  it('opens search on / outside a field, and never while typing or in an overlay', () => {
    expect(resolveKey({ key: '/' }, base)).toEqual({ type: 'search' })
    expect(resolveKey({ key: '/' }, { ...base, typing: true })).toEqual({ type: 'none' })
    expect(resolveKey({ key: '/' }, { ...base, overlayOpen: true })).toEqual({ type: 'none' })
    expect(resolveKey({ key: '/' }, { ...base, chordPending: true })).toEqual({ type: 'none' })
  })

  it('opens the palette on Ctrl or Cmd K, even while typing', () => {
    expect(resolveKey({ key: 'k', ctrlKey: true }, base)).toEqual({ type: 'palette' })
    expect(resolveKey({ key: 'K', metaKey: true }, { ...base, typing: true })).toEqual({
      type: 'palette',
    })
  })

  it('always lets Escape close the top layer', () => {
    expect(resolveKey({ key: 'Escape' }, { ...base, overlayOpen: true })).toEqual({
      type: 'escape',
    })
    expect(resolveKey({ key: 'Escape' }, { ...base, typing: true })).toEqual({ type: 'escape' })
  })

  it('ignores shortcuts while typing in a field', () => {
    for (const key of ['g', 'j', 'k', ' ', '?', 'Enter', '/']) {
      expect(resolveKey({ key }, { ...base, typing: true }), key).toEqual({ type: 'none' })
    }
  })

  it('ignores list keys while an overlay is open', () => {
    for (const key of ['g', 'j', ' ', '?']) {
      expect(resolveKey({ key }, { ...base, overlayOpen: true }), key).toEqual({ type: 'none' })
    }
  })
})
