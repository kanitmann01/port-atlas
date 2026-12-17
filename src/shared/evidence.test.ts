import { describe, expect, it } from 'vitest'
import {
  evidencePointerAvailable,
  isConcreteEvidencePointer,
  parseEvidencePointer,
} from './evidence.ts'

describe('evidence pointer validation', () => {
  it.each(['placeholder', 'todo', 'fabricated', 'xxxx', 'abcd', 'file.txt', 'n/a', 'the'])(
    'rejects placeholder evidence %s',
    (pointer) => {
      expect(isConcreteEvidencePointer(pointer)).toBe(false)
    },
  )

  it.each([
    'agent-desk:File/../ask.py',
    'agent-desk:File/./ask.py',
    'agent-desk:File//etc/ask.py',
    'agent-desk:File/src/../ask.py',
    'agent-desk:File/src/./ask.py',
    'agent-desk:File//src/ask.py',
    '/etc/ask.py',
    '../ask.py',
    'src/../ask.py',
    'src/./ask.py',
    'src//ask.py',
  ])('rejects traversal, dot and empty-segment evidence %s', (pointer) => {
    expect(isConcreteEvidencePointer(pointer)).toBe(false)
  })

  it.each([
    'src/example.ts',
    'src/sample.py',
    'src/test.ts',
    'src/ask.py',
    'src/module.zig',
    'src/program.sol',
    'src/model.nim',
    'src/build.groovy',
    'src/script.fs',
    'src/form.vb',
    'agent-desk:src/ask.py:4',
    'agent-desk:File/src/ask.py',
    'nexuus-bot:File/src/ask.ts',
  ])('accepts concrete evidence %s', (pointer) => {
    expect(isConcreteEvidencePointer(pointer)).toBe(true)
  })

  it('parses repo-prefixed derived line pointers as file pointers, not node ids', () => {
    expect(parseEvidencePointer('agent-desk:src/ask.py:4')).toEqual({
      kind: 'file',
      repo: 'agent-desk',
      path: 'src/ask.py',
      startLine: 4,
      endLine: 4,
    })
    expect(parseEvidencePointer('agent-desk:File/src/ask.py')).toEqual({
      kind: 'node',
      repo: 'agent-desk',
      nodeKind: 'File',
      local: 'File/src/ask.py',
      filePath: 'src/ask.py',
    })
  })

  it('checks derived file pointers against known files and line bounds', () => {
    const context = {
      repos: new Set(['agent-desk']),
      files: [{ repository: 'agent-desk', path: 'src/ask.py', lineCount: 10 }],
    }
    expect(evidencePointerAvailable('agent-desk:src/ask.py:4', context)).toBe(true)
    expect(evidencePointerAvailable('agent-desk:src/ask.py:11', context)).toBe(false)
    expect(evidencePointerAvailable('src/ask.py:4-8', context)).toBe(true)
    expect(evidencePointerAvailable('src/missing.py:4', context)).toBe(false)
    expect(evidencePointerAvailable('made-up-repo:src/ask.py:4', context)).toBe(false)
  })
})
