import { describe, expect, it } from 'vitest'
import {
  extendStep,
  NO_VOCABULARY,
  numberedLines,
  plainText,
  pointer,
  resolveMentions,
  slug,
  tableRows,
} from './common.ts'

describe('extendStep', () => {
  const document = { repository: 'agent-desk' as const, path: 'MVP.md', text: '' }
  const step = {
    index: 1,
    text: 'First line',
    evidence: pointer('agent-desk', 'MVP.md', 3, 3),
    mentions: [],
  }

  it('returns a new step with the continuation joined and its evidence extended', () => {
    const extended = extendStep(
      document,
      step,
      { number: 4, text: '  continued here' },
      NO_VOCABULARY,
    )

    expect(extended).toEqual({
      index: 1,
      text: 'First line continued here',
      evidence: pointer('agent-desk', 'MVP.md', 3, 4),
      mentions: [],
    })
  })

  it('leaves the step it was given untouched', () => {
    extendStep(document, step, { number: 4, text: '  continued here' }, NO_VOCABULARY)

    expect(step.text).toBe('First line')
    expect(step.evidence.endLine).toBe(3)
  })

  it('returns null for a line that is not an indented continuation', () => {
    expect(extendStep(document, step, { number: 4, text: 'next item' }, NO_VOCABULARY)).toBeNull()
    expect(extendStep(document, undefined, { number: 4, text: '  x' }, NO_VOCABULARY)).toBeNull()
  })
})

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
      { kind: 'screen', name: 'Settings', match: 'exact' },
    ])
  })

  it('finds an action named in plain prose', () => {
    expect(resolveMentions('press Retest on the card', vocabulary)).toEqual([
      { kind: 'action', name: 'Retest', match: 'exact' },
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
      { kind: 'screen', name: 'Settings', match: 'exact' },
    ])
  })

  it('ignores a quoted phrase that does not look like a name', () => {
    expect(resolveMentions('nothing reading "connected"', vocabulary)).toEqual([])
  })

  it('prefers the longest vocabulary name and lists mentions in text order', () => {
    const longer = { screens: ['Sales card', 'Sales'], actions: [] }
    expect(resolveMentions('the Sales card on the Inbox', longer)).toEqual([
      { kind: 'screen', name: 'Sales card', match: 'exact' },
    ])
  })

  it('records a spelling that differs only in case as a case variant, not a link', () => {
    expect(resolveMentions('open the inbox', vocabulary)).toEqual([
      { kind: 'screen', name: 'Inbox', match: 'case' },
    ])
  })

  it('keeps an exact match and a case variant of the same name apart', () => {
    expect(resolveMentions('Inbox, then inbox again', vocabulary)).toEqual([
      { kind: 'screen', name: 'Inbox', match: 'exact' },
      { kind: 'screen', name: 'Inbox', match: 'case' },
    ])
  })

  it('repeats a case variant only once', () => {
    expect(resolveMentions('inbox and INBOX', vocabulary)).toEqual([
      { kind: 'screen', name: 'Inbox', match: 'case' },
    ])
  })

  it('returns nothing for a step that names nothing', () => {
    expect(resolveMentions('Append one row, then wait.', vocabulary)).toEqual([])
  })

  it('returns nothing when the vocabulary is empty', () => {
    expect(resolveMentions('Open Settings and press Retest.', NO_VOCABULARY)).toEqual([])
  })
})

describe('tableRows', () => {
  it('skips a table header and its separator row', () => {
    expect(tableRows(numberedLines('| a | b |\n| --- | --- |\n| c | d |'))).toEqual([
      { cells: ['c', 'd'], line: 3 },
    ])
  })

  it('keeps an escaped pipe inside its cell', () => {
    expect(tableRows(numberedLines('| a \\| b | c |\n| --- | --- |\n| d \\| e | f |'))).toEqual([
      { cells: ['d | e', 'f'], line: 3 },
    ])
  })

  it('keeps a trailing escaped pipe and starts a new table after prose', () => {
    expect(tableRows(numberedLines('| h |\n| --- |\n| x \\|\nprose\n| y |'))).toEqual([
      { cells: ['x |'], line: 3 },
    ])
  })
})
