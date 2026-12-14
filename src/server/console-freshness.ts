import { createHash } from 'node:crypto'
import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

/** The build stamp the console build writes into the output folder (ticket #169). */
export const CONSOLE_STAMP_FILE = '.build-stamp.json'

interface ConsoleStamp {
  version: 1
  /** Hash of the console sources the build ran on (see consoleSourceHash). */
  sha256: string
  /**
   * Hash of the built assets in the output folder (see consoleAssetHash).
   * Binding both hashes stops a stamp written without a build (the
   * post-#169 walkthrough failure, ticket #173) from vouching for assets
   * that were never rebuilt from those sources.
   */
  assetSha256: string
}

/**
 * Relative POSIX paths of every regular file under a folder, sorted; empty
 * when absent. Symlinks are followed (stat, not the directory entry), so a
 * linked source file counts by its target contents instead of being silently
 * skipped. A directory whose real path was already walked is not walked
 * again, which keeps a symlink loop finite; entries are visited in name
 * order so which name a multiply linked folder lands under is deterministic.
 * A broken link (stat fails) is skipped, as an unreadable target cannot be
 * hashed honestly.
 */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return []
  const found: string[] = []
  const walkedDirs = new Set<string>()
  const walk = (current: string): void => {
    let real: string
    try {
      real = realpathSync(current)
    } catch {
      return
    }
    if (walkedDirs.has(real)) return
    walkedDirs.add(real)
    let entries: Dirent[]
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name)
      let stats: Stats
      try {
        stats = statSync(full)
      } catch {
        continue
      }
      if (stats.isDirectory()) walk(full)
      else if (stats.isFile()) found.push(relative(dir, full).split(sep).join('/'))
    }
  }
  walk(dir)
  return found.sort()
}

/**
 * The same bytes with every CRLF pair collapsed to a single LF, done on raw
 * bytes so non-UTF8 content hashes by its bytes instead of a lossy decode.
 * A lone CR (not followed by LF) is data and is kept.
 */
function normalizeLineEndings(bytes: Buffer): Buffer {
  const parts: Buffer[] = []
  let start = 0
  let index = 0
  while (index < bytes.length - 1) {
    if (bytes[index] === 13 && bytes[index + 1] === 10) {
      parts.push(bytes.subarray(start, index))
      parts.push(Buffer.from('\n'))
      index += 2
      start = index
    } else {
      index += 1
    }
  }
  if (parts.length === 0) return bytes
  parts.push(bytes.subarray(start))
  return Buffer.concat(parts)
}

/** Repository-root files whose change can change the built console (ticket #173). */
const REPO_ROOT_INPUTS = ['package.json', 'pnpm-lock.yaml']

/** Every `tsconfig*.json` file name at the repository root, sorted; empty when absent. */
function rootTsconfigs(repoRoot: string): string[] {
  if (!existsSync(repoRoot)) return []
  return readdirSync(repoRoot)
    .filter((name) => name.startsWith('tsconfig') && name.endsWith('.json'))
    .sort()
}

/**
 * A content hash of everything that can change the built console, keyed by
 * POSIX path relative to the repository root (the parent of `consoleRoot`)
 * and sorted: every file under `console/src` and, when present,
 * `console/public`, plus `console/index.html` and `console/vite.config.ts`,
 * plus `package.json`, `pnpm-lock.yaml` and every root `tsconfig*.json`.
 * The root set is deliberately conservative: a change that cannot affect
 * the bundle (for example `tsconfig.node.json`) only forces a rebuild,
 * while an update that could affect it (a Vite config tweak, a dependency
 * bump followed by `pnpm install`) can no longer slip past silently.
 * Files are hashed as raw bytes with CRLF normalised to LF, so a checkout
 * that converts line endings on the way in hashes the same as a build that
 * ran on another checkout setting. Returns null when no console source
 * exists at all, which is the packaged shape (only the built folder
 * shipped): the gate is on the console sources, so a shipped `package.json`
 * beside a bundle never by itself manufactures a hash to refuse against.
 * Both the build stamp writer and the serve checker call this helper, so
 * they always hash the same input set.
 */
export function consoleSourceHash(consoleRoot: string): string | null {
  const repoRoot = dirname(consoleRoot)
  const consoleInputs = [
    ...filesUnder(join(consoleRoot, 'src')).map((path) => `console/src/${path}`),
    ...filesUnder(join(consoleRoot, 'public')).map((path) => `console/public/${path}`),
    ...(existsSync(join(consoleRoot, 'index.html')) ? ['console/index.html'] : []),
    ...(existsSync(join(consoleRoot, 'vite.config.ts')) ? ['console/vite.config.ts'] : []),
  ]
  if (consoleInputs.length === 0) return null
  const inputs = [
    ...consoleInputs,
    ...REPO_ROOT_INPUTS.filter((name) => existsSync(join(repoRoot, name))),
    ...rootTsconfigs(repoRoot),
  ].sort()
  const hash = createHash('sha256')
  for (const path of inputs) {
    const absolute = path.startsWith('console/')
      ? join(consoleRoot, path.slice('console/'.length))
      : join(repoRoot, path)
    const bytes = normalizeLineEndings(readFileSync(absolute))
    hash.update(path)
    hash.update('\0')
    hash.update(bytes)
    hash.update('\0')
  }
  return hash.digest('hex')
}

/**
 * A content hash of the built assets in an output folder: every regular
 * file under it except the stamp itself, keyed by relative POSIX path and
 * sorted, hashed as raw bytes (the build wrote them, so no line-ending
 * normalisation applies). Returns null when the folder holds no asset.
 */
export function consoleAssetHash(consoleDir: string): string | null {
  const inputs = filesUnder(consoleDir).filter((path) => path !== CONSOLE_STAMP_FILE)
  if (inputs.length === 0) return null
  const hash = createHash('sha256')
  for (const path of inputs) {
    hash.update(path)
    hash.update('\0')
    hash.update(readFileSync(join(consoleDir, path)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

/** Read the stamp a build left in the output folder; null when missing or unreadable. */
function readStamp(consoleDir: string): ConsoleStamp | null {
  const stampPath = join(consoleDir, CONSOLE_STAMP_FILE)
  if (!existsSync(stampPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(stampPath, 'utf8')) as Partial<ConsoleStamp>
    if (
      parsed.version !== 1 ||
      typeof parsed.sha256 !== 'string' ||
      typeof parsed.assetSha256 !== 'string'
    ) {
      return null
    }
    return { version: 1, sha256: parsed.sha256, assetSha256: parsed.assetSha256 }
  } catch {
    return null
  }
}

/**
 * Write the stamp for a build whose output folder is `consoleDir`, binding
 * the given source hash to the assets currently in that folder. The caller
 * must invoke this after the bundle is fully written (the Vite plugin does
 * so in closeBundle), so the asset hash covers the final files. Throws
 * when the folder holds no asset: stamping an unbuilt folder is exactly
 * the failure this binding exists to refuse.
 */
export function writeConsoleStamp(consoleDir: string, sha256: string): void {
  const assetSha256 = consoleAssetHash(consoleDir)
  if (assetSha256 === null) {
    throw new Error(`cannot stamp ${consoleDir}: it holds no built assets`)
  }
  const stamp: ConsoleStamp = { version: 1, sha256, assetSha256 }
  writeFileSync(join(consoleDir, CONSOLE_STAMP_FILE), `${JSON.stringify(stamp, null, 2)}\n`)
}

export type ConsoleFreshness = 'fresh' | 'stale'

/**
 * Whether a built console still matches the console sources in this tree.
 * Both halves of the stamp the build wrote are recomputed and compared: a
 * fresh hash of the sources against the stamped source hash, and a fresh
 * hash of the built assets against the stamped asset hash. Any mismatch,
 * or a built folder with no readable stamp while its sources are present,
 * is stale. Binding the assets matters: a stamp freshly written for the
 * current sources beside old assets (written without a build) no longer
 * vouches for them. When the sources are absent (a packaged install that
 * ships only the built folder, stamp and assets together as built) there
 * is nothing to compare either hash against and the bundle is accepted as
 * shipped: it is the only console the package contains, it cannot silently
 * lag its own sources, and refusing it would brick serve with no rebuild
 * path, since a packaged install carries no sources or build config.
 */
export function consoleFreshness(consoleDir: string, consoleRoot: string): ConsoleFreshness {
  const current = consoleSourceHash(consoleRoot)
  if (current === null) return 'fresh'
  const stamp = readStamp(consoleDir)
  if (stamp === null) return 'stale'
  if (stamp.sha256 !== current) return 'stale'
  const assetHash = consoleAssetHash(consoleDir)
  if (assetHash === null || assetHash !== stamp.assetSha256) return 'stale'
  return 'fresh'
}
