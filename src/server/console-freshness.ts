import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/** The build stamp the console build writes into the output folder (ticket #169). */
export const CONSOLE_STAMP_FILE = '.build-stamp.json'

interface ConsoleStamp {
  version: 1
  sha256: string
}

/** Relative POSIX paths of every file under a folder, sorted; empty when absent. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return []
  const found: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) found.push(relative(dir, full).split(sep).join('/'))
    }
  }
  walk(dir)
  return found.sort()
}

/**
 * A content hash of the console sources beside a built console folder: every
 * file under `src/` plus the page shell `index.html`, keyed by relative path.
 * Line endings are normalised to LF before hashing, so a checkout that
 * converts CRLF on the way in hashes the same as the build that ran on
 * another checkout setting. Returns null when neither input exists, which
 * is the packaged shape (only the built folder shipped).
 */
export function consoleSourceHash(consoleRoot: string): string | null {
  const inputs = [
    ...filesUnder(join(consoleRoot, 'src')).map((path) => `src/${path}`),
    ...(existsSync(join(consoleRoot, 'index.html')) ? ['index.html'] : []),
  ].sort()
  if (inputs.length === 0) return null
  const hash = createHash('sha256')
  for (const path of inputs) {
    const bytes = readFileSync(join(consoleRoot, path)).toString('utf8').replace(/\r\n/g, '\n')
    hash.update(path)
    hash.update('\0')
    hash.update(bytes)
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
    if (parsed.version !== 1 || typeof parsed.sha256 !== 'string') return null
    return { version: 1, sha256: parsed.sha256 }
  } catch {
    return null
  }
}

/** Write the stamp for a build whose output folder is `consoleDir`. */
export function writeConsoleStamp(consoleDir: string, sha256: string): void {
  const stamp: ConsoleStamp = { version: 1, sha256 }
  writeFileSync(join(consoleDir, CONSOLE_STAMP_FILE), `${JSON.stringify(stamp, null, 2)}\n`)
}

export type ConsoleFreshness = 'fresh' | 'stale'

/**
 * Whether a built console still matches the console sources in this tree.
 * The stamp the build wrote is compared with a fresh hash of the sources:
 * a mismatch, or a built folder with no readable stamp while its sources
 * are present, is stale. When the sources are absent (a packaged install
 * that ships only the built folder) there is nothing to compare against
 * and the bundle is accepted as shipped: it is the only console the
 * package contains, so it cannot silently lag its own sources.
 */
export function consoleFreshness(consoleDir: string, consoleRoot: string): ConsoleFreshness {
  const current = consoleSourceHash(consoleRoot)
  if (current === null) return 'fresh'
  const stamp = readStamp(consoleDir)
  if (stamp === null) return 'stale'
  return stamp.sha256 === current ? 'fresh' : 'stale'
}
