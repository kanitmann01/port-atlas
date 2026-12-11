import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { BuildRecord } from '../core/graph/store.ts'
import { GraphStore } from '../core/graph/store.ts'
import { DB_FILE, type Workspace } from '../core/workspace/config.ts'
import type { BuildMetadata } from '../shared/contracts.ts'

/** Open the workspace graph database, or null when nothing has been built. */
export function openGraphStore(workspace: Workspace): GraphStore | null {
  const dbPath = join(workspace.cacheDir, DB_FILE)
  return existsSync(dbPath) ? new GraphStore(dbPath) : null
}

/** The current graph build, read without creating the database when it is absent. */
export function readCurrentBuild(workspace: Workspace): BuildRecord | null {
  const store = openGraphStore(workspace)
  if (store === null) return null
  try {
    return store.currentBuild()
  } finally {
    store.close()
  }
}

/** The pins of a build as `{ repositoryName: commit }`. */
export function buildPins(metadata: BuildMetadata): Record<string, string> {
  const pins: Record<string, string> = {}
  for (const [name, entry] of Object.entries(metadata.repos)) {
    if (entry !== undefined && entry !== null) pins[name] = entry.commit
  }
  return pins
}
