import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { temporaryPath, writeJsonAtomic } from './write.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'atlas-write-'))
}

describe('the atomic JSON writer', () => {
  it('gives every write its own temporary file, named for the process', () => {
    const path = join(tempDir(), 'P-001.json')

    const first = temporaryPath(path)
    const second = temporaryPath(path)

    expect(first).not.toBe(second)
    expect(first).toContain(String(process.pid))
    expect(second).toContain(String(process.pid))
    expect(first.endsWith('.tmp')).toBe(true)
    expect(second.endsWith('.tmp')).toBe(true)
  })

  it('writes one sorted-key file and leaves no temporary file behind', () => {
    const dir = tempDir()
    const path = join(dir, 'nested', 'P-001.json')

    writeJsonAtomic(path, { b: 2, a: 1 })

    expect(readFileSync(path, 'utf8')).toBe('{"a":1,"b":2}\n')
    expect(readdirSync(join(dir, 'nested'))).toEqual(['P-001.json'])
  })

  it('removes its temporary file when the rename fails', () => {
    const dir = tempDir()
    const path = join(dir, 'taken')
    // A directory in the target's place makes the rename fail.
    mkdirSync(path)

    expect(() => writeJsonAtomic(path, { a: 1 })).toThrow()

    expect(readdirSync(dir)).toEqual(['taken'])
  })

  it('keeps both writes when two writers interleave before their rename', () => {
    // The worst interleaving: both writers have written their temporary file
    // and neither has renamed it yet. One shared name would lose the first.
    const dir = tempDir()
    const path = join(dir, 'P-001.json')
    const decided = temporaryPath(path)
    const retried = temporaryPath(path)
    writeFileSync(decided, '{"decision":"accepted"}\n')
    writeFileSync(retried, '{"decision":"pending"}\n')

    renameSync(decided, path)
    renameSync(retried, path)

    expect(readFileSync(path, 'utf8')).toBe('{"decision":"pending"}\n')
    expect(readdirSync(dir)).toEqual(['P-001.json'])
  })
})
