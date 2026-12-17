import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { asJson, canonicalJson } from '../../shared/json.ts'
import {
  SCOPE_PLANS_FILE,
  type ScopePlanApproval,
  type ScopePlanCreation,
  type ScopePlanRevision,
  type ScopePlanStore,
  scopePlanStoreSchema,
} from '../../shared/scope-plan.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { writeJsonAtomic } from '../registry/write.ts'
import { verifyScopePlanStore } from './integrity.ts'

/**
 * The tracked scope plan store (`registry/scope-plans.json`): immutable plan
 * revisions, append-only owner approvals and append-only creation records.
 * Historical revisions stay readable forever; a later revision is appended
 * and never rewrites an earlier one.
 */

export function scopePlansPath(registryDir: string): string {
  return join(registryDir, SCOPE_PLANS_FILE)
}

function storeInvalid(message: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.scopePlanInvalid,
    message,
    why,
    fix: 'Fix registry/scope-plans.json so it matches the scope plan schema, or remove it to start with no scope plans',
    preserved: 'nothing was changed',
  })
}

export function emptyScopePlanStore(): ScopePlanStore {
  return { schemaVersion: 1, revisions: [], approvals: [], creations: [] }
}

export function loadScopePlanStore(registryDir: string): ScopePlanStore {
  const path = scopePlansPath(registryDir)
  if (!existsSync(path)) return emptyScopePlanStore()
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw storeInvalid(
      `Scope plan file ${SCOPE_PLANS_FILE} is not valid JSON`,
      `${path} could not be parsed`,
    )
  }
  const parsed = scopePlanStoreSchema.safeParse(raw)
  if (!parsed.success) {
    throw storeInvalid(
      `Scope plan file ${SCOPE_PLANS_FILE} does not match the scope plan schema`,
      parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    )
  }
  verifyScopePlanStore(parsed.data)
  return parsed.data
}

/**
 * Serialize scope plan writes with one exclusive lock file so two processes
 * cannot allocate the same item ids or overwrite each other's store update.
 */
export function acquireScopePlanLock(registryDir: string, subject: string): () => void {
  const lockPath = join(registryDir, 'scope-plans.lock')
  mkdirSync(registryDir, { recursive: true })
  let fd: number
  try {
    fd = openSync(lockPath, 'wx')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new AtlasError({
        code: ATLAS_CODES.scopePlanBusy,
        message: 'Another scope plan write is in progress',
        why: `lock registry/scope-plans.lock is held during a concurrent ${subject}`,
        fix: 'Wait for the other write to finish; if no scope plan write is running, remove the stale registry/scope-plans.lock and retry',
        preserved: 'nothing was changed: no scope plan write started',
      })
    }
    throw error
  }
  try {
    writeSync(
      fd,
      `${process.pid}
`,
    )
  } finally {
    closeSync(fd)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    try {
      rmSync(lockPath, { force: true })
    } catch {
      // The write already finished; a leftover lock is reported on the next attempt.
    }
  }
}

export function saveScopePlanStore(registryDir: string, store: ScopePlanStore): ScopePlanStore {
  const validated = scopePlanStoreSchema.parse(store)
  writeJsonAtomic(scopePlansPath(registryDir), asJson(validated))
  return validated
}

export function revisionsForPlan(store: ScopePlanStore, planId: string): ScopePlanRevision[] {
  return store.revisions
    .filter((revision) => revision.planId === planId)
    .sort((a, b) => a.revision - b.revision)
}

export function latestRevisionForPlan(
  store: ScopePlanStore,
  planId: string,
): ScopePlanRevision | null {
  const revisions = revisionsForPlan(store, planId)
  return revisions[revisions.length - 1] ?? null
}

export function approvalsForPlan(store: ScopePlanStore, planId: string): ScopePlanApproval[] {
  return store.approvals
    .filter((approval) => approval.planId === planId)
    .sort((a, b) => a.revision - b.revision)
}

export function creationForRevision(
  store: ScopePlanStore,
  planId: string,
  revision: number,
): ScopePlanCreation | null {
  return (
    store.creations.find(
      (creation) => creation.planId === planId && creation.revision === revision,
    ) ?? null
  )
}

/** A stable plan id for a discovered capability id. */
export function scopePlanIdForCapability(sourceRepo: string, capabilityId: string): string {
  const prefix = `cap:${sourceRepo}:`
  const raw = capabilityId.startsWith(prefix)
    ? capabilityId.slice(prefix.length)
    : capabilityId.replace(/^cap:[^:]+:/, '')
  const suffix = raw.replace(/[^A-Za-z0-9._+-]+/g, '-').replace(/^-+|-+$/g, '') || 'capability'
  return `plan:${sourceRepo}:${suffix}`
}

/** A stable plan id for an explicit requested scope. */
export function scopePlanIdForExplicit(
  sourceRepo: string,
  unitIds: readonly string[],
  files: readonly string[],
): string {
  const digest = createHash('sha256')
    .update(
      canonicalJson({
        sourceRepo,
        unitIds: [...new Set(unitIds)].sort(),
        files: [...new Set(files)].sort(),
      }),
      'utf8',
    )
    .digest('hex')
  return `plan:${sourceRepo}:scope-${digest.slice(0, 10)}`
}

/** Every plan id known in the store, sorted. */
export function knownPlanIds(store: ScopePlanStore): string[] {
  return [...new Set(store.revisions.map((revision) => revision.planId))].sort()
}
