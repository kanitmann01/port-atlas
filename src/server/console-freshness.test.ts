import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CONSOLE_STAMP_FILE,
  consoleAssetHash,
  consoleFreshness,
  consoleSourceHash,
} from './console-freshness.ts'

const roots: string[] = []

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-freshness-'))
  roots.push(root)
  mkdirSync(join(root, 'console', 'src'), { recursive: true })
  mkdirSync(join(root, 'console', 'dist'), { recursive: true })
  writeFileSync(join(root, 'console', 'index.html'), '<div id="root"></div>')
  writeFileSync(join(root, 'console', 'vite.config.ts'), 'export default {}\n')
  writeFileSync(join(root, 'console', 'src', 'app.ts'), 'export const a = 1\n')
  writeFileSync(join(root, 'console', 'dist', 'index.html'), '<div id="root"></div>')
  writeFileSync(join(root, 'package.json'), '{"name":"fixture"}\n')
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 1\n')
  writeFileSync(join(root, 'tsconfig.base.json'), '{}\n')
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/**
 * Hand-write a fixture stamp from the read helpers alone, simulating the
 * stamp a genuine build leaves. The production writer exists only in
 * console/vite.config.ts (ticket #173 verifier follow-up), so tests must
 * never import one: building the JSON here is deliberately explicit about
 * the fact that the hashes are tamper-evidence a local writer could forge,
 * not a signature.
 */
function writeFixtureStamp(consoleDir: string, sha256: string): void {
  const assetSha256 = consoleAssetHash(consoleDir)
  if (assetSha256 === null) throw new Error('fixture dist holds no assets to stamp')
  const stamp = { version: 1, sha256, assetSha256 }
  writeFileSync(join(consoleDir, CONSOLE_STAMP_FILE), `${JSON.stringify(stamp, null, 2)}\n`)
}

describe('console build stamp (ticket #169)', () => {
  it('is fresh when the stamp matches the sources and stale when a source changes', () => {
    const root = fixture()
    const consoleRoot = join(root, 'console')
    const consoleDir = join(consoleRoot, 'dist')
    const hash = consoleSourceHash(consoleRoot)
    expect(hash).not.toBeNull()
    writeFixtureStamp(consoleDir, hash as string)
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

  // Ticket #173: a change outside console/src that can change the bundle
  // (the Vite config, the lockfile after pnpm install, package.json, a root
  // tsconfig) must go stale on its own, with no console source touched.
  it('goes stale on a vite-config-only change and stays fresh when unchanged', () => {
    const root = fixture()
    const consoleRoot = join(root, 'console')
    const consoleDir = join(consoleRoot, 'dist')
    const hash = consoleSourceHash(consoleRoot)
    expect(hash).not.toBeNull()
    writeFixtureStamp(consoleDir, hash as string)
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('fresh')
    writeFileSync(join(consoleRoot, 'vite.config.ts'), 'export default { changed: true }\n')
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('stale')
  })

  it('goes stale on a lockfile-only change', () => {
    const root = fixture()
    const consoleRoot = join(root, 'console')
    const consoleDir = join(consoleRoot, 'dist')
    const hash = consoleSourceHash(consoleRoot)
    expect(hash).not.toBeNull()
    writeFixtureStamp(consoleDir, hash as string)
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('fresh')
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 2\n')
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('stale')
  })

  it('goes stale on a package.json-only and a root-tsconfig-only change', () => {
    const root = fixture()
    const consoleRoot = join(root, 'console')
    const consoleDir = join(consoleRoot, 'dist')
    const hash = consoleSourceHash(consoleRoot)
    expect(hash).not.toBeNull()
    writeFixtureStamp(consoleDir, hash as string)
    writeFileSync(join(root, 'package.json'), '{"name":"fixture","version":"2"}\n')
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('stale')
    writeFixtureStamp(consoleDir, consoleSourceHash(consoleRoot) as string)
    writeFileSync(join(root, 'tsconfig.base.json'), '{"compilerOptions":{}}\n')
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('stale')
  })

  it('hashes raw bytes: a non-UTF8 byte change goes stale', () => {
    const root = fixture()
    const consoleRoot = join(root, 'console')
    const binary = join(consoleRoot, 'src', 'blob.bin')
    writeFileSync(binary, Buffer.from([0xff, 0x41, 0x0d, 0x0a]))
    const before = consoleSourceHash(consoleRoot)
    // 0xff and 0xfe both decode lossily to U+FFFD; only a raw-byte hash sees this.
    writeFileSync(binary, Buffer.from([0xfe, 0x41, 0x0d, 0x0a]))
    expect(consoleSourceHash(consoleRoot)).not.toBe(before)
  })

  it('follows a symlinked source file and terminates on a directory loop', () => {
    const root = fixture()
    const consoleRoot = join(root, 'console')
    const target = join(root, 'outside.ts')
    writeFileSync(target, 'export const linked = 1\n')
    const link = join(consoleRoot, 'src', 'linked.ts')
    try {
      symlinkSync(target, link, 'file')
      symlinkSync(join(consoleRoot, 'src'), join(consoleRoot, 'src', 'loop'), 'junction')
    } catch {
      // Creating links needs privilege on some Windows setups; the behaviour
      // is pinned wherever links can be created (CI runs on Linux).
      return
    }
    const linked = consoleSourceHash(consoleRoot)
    expect(linked).not.toBeNull()
    writeFileSync(target, 'export const linked = 2\n')
    // The linked file counts by its target contents, and the loop link added
    // no second copy of the folder (the hash stayed finite and changed).
    expect(consoleSourceHash(consoleRoot)).not.toBe(linked)
  })

  // Ticket #173 (walkthrough follow-up, tamper-evidence): the stamp binds
  // the built assets, so assets changed AFTER a genuine build stamped them
  // are refused. The order here is deliberate: stamp first (over the good
  // assets a build would have written), then change the assets. The
  // reverse order (stamping old assets) is not prevented by the hash
  // itself, since a local writer can hand-write stamp JSON from the read
  // helpers; it is prevented by caller isolation, the stamp writer living
  // only in console/vite.config.ts. The property is accident-resistance,
  // not adversarial resistance, matching the source-hash half.
  it('refuses assets changed after the stamp was written over good assets', () => {
    const root = fixture()
    const consoleRoot = join(root, 'console')
    const consoleDir = join(consoleRoot, 'dist')
    const hash = consoleSourceHash(consoleRoot)
    expect(hash).not.toBeNull()
    writeFixtureStamp(consoleDir, hash as string)
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('fresh')
    // The source hash in the stamp still matches the tree, but the assets
    // beside it are no longer the assets that stamp was written over.
    writeFileSync(join(consoleDir, 'index.html'), '<div id="root">OLD ASSETS</div>')
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('stale')
    // Restoring the exact stamped assets matches the stamp again.
    writeFileSync(join(consoleDir, 'index.html'), '<div id="root"></div>')
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('fresh')
  })

  it('refuses a stamp tampered in either hash, and a pre-#173 stamp with no asset hash', () => {
    const root = fixture()
    const consoleRoot = join(root, 'console')
    const consoleDir = join(consoleRoot, 'dist')
    const stampPath = join(consoleDir, CONSOLE_STAMP_FILE)
    const hash = consoleSourceHash(consoleRoot) as string
    writeFixtureStamp(consoleDir, hash)
    const readStampJson = (): Record<string, unknown> =>
      JSON.parse(readFileSync(stampPath, 'utf8')) as Record<string, unknown>
    const writeStampJson = (value: Record<string, unknown>): void => {
      writeFileSync(stampPath, `${JSON.stringify(value, null, 2)}\n`)
    }
    const good = readStampJson()
    writeStampJson({ ...good, sha256: '0'.repeat(64) })
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('stale')
    writeStampJson({ ...good, assetSha256: '0'.repeat(64) })
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('stale')
    // A stamp from before asset binding (source hash only) cannot vouch
    // for the assets, so it is stale beside present sources.
    writeStampJson({ version: 1, sha256: hash })
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('stale')
    writeStampJson(good)
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('fresh')
  })

  it('is stale with no stamp beside present sources, and fresh when sources are absent', () => {
    const root = fixture()
    const consoleRoot = join(root, 'console')
    const consoleDir = join(consoleRoot, 'dist')
    expect(consoleFreshness(consoleDir, consoleRoot)).toBe('stale')
    // A packaged install shipping only the built folder cannot lag its own
    // sources, so the absence of sources is accepted rather than refused.
    // The fixture root carries package.json, pnpm-lock.yaml and a tsconfig,
    // so this also pins that root files alone never manufacture a hash.
    expect(consoleSourceHash(join(root, 'packaged'))).toBeNull()
    expect(consoleFreshness(consoleDir, join(root, 'packaged'))).toBe('fresh')
    // Sources-absent acceptance covers the asset hash too (ticket #173): a
    // packaged bundle ships stamp and assets together and has no rebuild
    // path, so even a stamp that cannot be verified against sources is
    // accepted as shipped rather than bricking serve.
    writeFileSync(
      join(consoleDir, CONSOLE_STAMP_FILE),
      `${JSON.stringify({ version: 1, sha256: '0'.repeat(64) })}\n`,
    )
    expect(consoleFreshness(consoleDir, join(root, 'packaged'))).toBe('fresh')
  })
})
