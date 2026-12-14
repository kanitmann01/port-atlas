import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { consoleFreshness, consoleSourceHash, writeConsoleStamp } from './console-freshness.ts'

const roots: string[] = []

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-freshness-'))
  roots.push(root)
  mkdirSync(join(root, 'console', 'src'), { recursive: true })
  mkdirSync(join(root, 'console', 'dist'), { recursive: true })
  writeFileSync(join(root, 'console', 'index.html'), '<div id="root"></div>')
  writeFileSync(join(root, 'console', 'src', 'app.ts'), 'export const a = 1\n')
  writeFileSync(join(root, 'console', 'dist', 'index.html'), '<div id="root"></div>')
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('console build stamp (ticket #169)', () => {
  it('is fresh when the stamp matches the sources and stale when a source changes', () => {
    const root = fixture()
    const consoleRoot = join(root, 'console')
    const consoleDir = join(consoleRoot, 'dist')
    const hash = consoleSourceHash(consoleRoot)
    expect(hash).not.toBeNull()
    writeConsoleStamp(consoleDir, hash as string)
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('fresh')
    writeFileSync(join(consoleRoot, 'src', 'app.ts'), 'export const a = 2\n')
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('stale')
  })

  it('hashes the same across CRLF and LF checkouts of the same source', () => {
    const root = fixture()
    const consoleRoot = join(root, 'console')
    const before = consoleSourceHash(consoleRoot)
    writeFileSync(join(consoleRoot, 'src', 'app.ts'), 'export const a = 1\r\n')
    expect(consoleSourceHash(consoleRoot)).toBe(before)
  })

  it('is stale with no stamp beside present sources, and fresh when sources are absent', () => {
    const root = fixture()
    const consoleRoot = join(root, 'console')
    const consoleDir = join(consoleRoot, 'dist')
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('stale')
    // A packaged install shipping only the built folder cannot lag its own
    // sources, so the absence of sources is accepted rather than refused.
    expect(consoleSourceHash(join(root, 'packaged'))).toBeNull()
    expect(consoleFreshness(consoleDir, join(root, 'packaged'))).toBe('fresh')
  })
})
