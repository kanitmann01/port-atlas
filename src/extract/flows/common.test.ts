import { describe, expect, it } from 'vitest'
import {
  NO_VOCABULARY,
  numberedLines,
  plainText,
  pointer,
  resolveMentions,
  slug,
} from './common.ts'

describe('numberedLines', () => {
  it('numbers lines from one and keeps blank lines', () => {
    expect(numberedLines('a\n\nb')).toEqual([
      { number: 1, text: 'a' },
      { number: 2, text: '' },
      { number: 3, text: 'b' },
    ])
  })

  it('accepts CRLF line endings', () => {
    expect(numberedLines('a\r\nb\r\n')).toEqual([
      { number: 1, text: 'a' },
      { number: 2, text: 'b' },
      { number: 3, text: '' },
    ])
  })
})

describe('pointer', () => {
  it('builds an evidence pointer with an inclusive range', () => {
    expect(pointer('nexuus-bot', 'docs/todos.md', 4, 6)).toEqual({
      repository: 'nexuus-bot',
      path: 'docs/todos.md',
      startLine: 4,
      endLine: 6,
    })
  })
})

describe('plainText', () => {
  it('drops emphasis markers and keeps the words', () => {
    expect(plainText('A **bold** and `code` word')).toBe('A bold and code word')
  })

  it('reduces a markdown link to its text', () => {
    expect(plainText('see [the spec](engagement/spec.md)')).toBe('see the spec')
  })

  it('leaves underscores inside identifiers alone', () => {
    expect(plainText('the MODEL_NOT_CONFIGURED code')).toBe('the MODEL_NOT_CONFIGURED code')
  })
})

describe('slug', () => {
  it('lowercases and joins words with dashes', () => {
    expect(slug('S1. Dashboard')).toBe('s1-dashboard')
  })

  it('never returns an empty key', () => {
    expect(slug('***')).toBe('flow')
  })
})

describe('resolveMentions', () => {
  const vocabulary = {
    screens: ['Dashboard', 'Inbox', 'Settings'],
    actions: ['Retest', 'Add plugin'],
  }

  it('finds a screen named in plain prose', () => {
    expect(resolveMentions('Settings, key form first.', vocabulary)).toEqual([
      { kind: 'screen', name: 'Settings' },
    ])
  })

  it('finds an action named in plain prose', () => {
    expect(resolveMentions('press Retest on the card', vocabulary)).toEqual([
      { kind: 'action', name: 'Retest' },
    ])
  })

  it('never matches a name inside a longer word', () => {
    expect(resolveMentions('the InboxZero rule', vocabulary)).toEqual([])
  })

  it('reports a quoted name that matches no screen or action as unknown', () => {
    expect(resolveMentions('Click "Try it with sample data".', vocabulary)).toEqual([
      { kind: 'unknown', name: 'Try it with sample data' },
    ])
  })

  it('does not repeat a quoted name the vocabulary already resolved', () => {
    expect(resolveMentions('Open "Settings" now.', vocabulary)).toEqual([
      { kind: 'screen', name: 'Settings' },
    ])
  })

  it('ignores a quoted phrase that does not look like a name', () => {
    expect(resolveMentions('nothing reading "connected"', vocabulary)).toEqual([])
  })

  it('prefers the longest vocabulary name and lists mentions in text order', () => {
    const longer = { screens: ['Sales card', 'Sales'], actions: [] }
    expect(resolveMentions('the Sales card on the Inbox', longer)).toEqual([
      { kind: 'screen', name: 'Sales card' },
    ])
  })

  it('returns nothing for a step that names nothing', () => {
    expect(resolveMentions('Append one row, then wait.', vocabulary)).toEqual([])
  })

  it('returns nothing when the vocabulary is empty', () => {
    expect(resolveMentions('Open Settings and press Retest.', NO_VOCABULARY)).toEqual([])
  })
})
