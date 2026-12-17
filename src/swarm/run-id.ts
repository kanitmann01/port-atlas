import { randomBytes } from 'node:crypto'

/** A run id that sorts by time: run-<UTC stamp>-<random>. */
export function newRunId(now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  return `run-${stamp}-${randomBytes(3).toString('hex')}`
}
