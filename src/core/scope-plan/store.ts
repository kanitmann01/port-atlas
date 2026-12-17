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
import { asJson, canonicalJson, type Json } from '../../shared/json.ts'
import {
  SCOPE_PLANS_FILE,
  type ScopePlanApproval,
  type ScopePlanCreation,
  type ScopePlanRevision,
  type ScopePlanStore,
  scopePlanApprovalSchema,
  scopePlanCreationSchema,
  scopePlanIdSchema,
  scopePlanRevisionSchema,
  scopePlanStoreSchema,
} from '../../shared/scope-plan.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { writeJsonAtomic } from '../registry/write.ts'

/**
 * The tracked scope plan store (`registry/scope-plans.json`): immutable plan
 * revisions, append-only owner approvals and append-only creation records.
 * Historical revisions stay readable forever; a later revision is appended
 * and never rewrites an earlier one.
 *
 * Loading is tolerant per record: the JSON envelope is parsed minimally and
 * each revision, approval and creation is validated on its own. A
 * schema-invalid record is quarantined under its plan id (or a synthetic
 * invalid-record id when its plan id is missing, unknown or malformed) so
 * unrelated valid plans keep loading, listing and writing normally. Only
 * unparseable JSON or an unsupported envelope version refuses globally.
 */

export type ScopePlanRecordKind = 'revision' | 'approval' | 'creation'

/** One schema-invalid stored record, quarantined to its own plan. */
export interface QuarantinedScopePlanRecord {
  kind: ScopePlanRecordKind
  /** Known plan id, or a synthetic invalid-record id when none can be read. */
  planId: string
  index: number
  reason: string
  raw: unknown
}

/** The loaded store with quarantined raw records preserved for later writes. */
export interface LoadedScopePlanStore extends ScopePlanStore {
  quarantine: QuarantinedScopePlanRecord[]
}

export type ScopePlanStoreInput =
  | LoadedScopePlanStore
  | (ScopePlanStore & { quarantine?: readonly QuarantinedScopePlanRecord[] | undefined })

export interface ScopePlanStoreOptions {
  /** Read and write the isolated validation-simulation scope plan overlay. */
  validationOnly?: boolean | undefined
}

export const SCOPE_PLANS_VALIDATION_FILE = 'scope-plans.validation.json'

export function scopePlansPath(registryDir: string, options: ScopePlanStoreOptions = {}): string {
  return join(
    registryDir,
    options.validationOnly === true ? SCOPE_PLANS_VALIDATION_FILE : SCOPE_PLANS_FILE,
  )
}

function storeInvalid(message: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.scopePlanInvalid,
    message,
    why,
    fix: 'Fix registry/scope-plans.json so it is valid JSON with revisions, approvals and creations arrays, or remove it to start with no scope plans',
    preserved: 'nothing was changed',
  })
}

function unsupportedVersion(version: unknown): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.scopePlanUnsupportedVersion,
    message: `Scope plan store schemaVersion ${String(version ?? '(missing)')} is not supported`,
    why: 'registry/scope-plans.json uses an older or unknown envelope or digest shape; this build reads schemaVersion 2 with revision-identity content digests',
    fix: 'Migrate the workspace scope plan store to the current schema (recreate or remove the legacy store after reviewing it), then retry',
    preserved: 'nothing was changed: the unsupported scope plan store was refused before any write',
  })
}

export function emptyScopePlanStore(): LoadedScopePlanStore {
  return { schemaVersion: 2, revisions: [], approvals: [], creations: [], quarantine: [] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function quarantineReason(error: {
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>
}): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`)
    .join('; ')
}

function recordPlanId(raw: unknown, kind: ScopePlanRecordKind, index: number): string {
  if (
    isRecord(raw) &&
    typeof raw.planId === 'string' &&
    scopePlanIdSchema.safeParse(raw.planId).success
  ) {
    return raw.planId
  }
  return `invalid-record:${kind}:${index}`
}

function parseRecordArray<T>(
  kind: ScopePlanRecordKind,
  entries: readonly unknown[],
  schema: {
    safeParse(
      value: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: Parameters<typeof quarantineReason>[0] }
  },
): { valid: T[]; quarantine: QuarantinedScopePlanRecord[] } {
  const valid: T[] = []
  const quarantine: QuarantinedScopePlanRecord[] = []
  entries.forEach((raw, index) => {
    const parsed = schema.safeParse(raw)
    if (parsed.success) {
      valid.push(parsed.data)
      return
    }
    quarantine.push({
      kind,
      planId: recordPlanId(raw, kind, index),
      index,
      reason: quarantineReason(parsed.error),
      raw,
    })
  })
  return { valid, quarantine }
}

export function loadScopePlanStore(
  registryDir: string,
  options: ScopePlanStoreOptions = {},
): LoadedScopePlanStore {
  const path = scopePlansPath(registryDir, options)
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
  if (!isRecord(raw)) {
    throw storeInvalid(
      `Scope plan file ${SCOPE_PLANS_FILE} is not a JSON object`,
      `${path} parsed to ${Array.isArray(raw) ? 'an array' : typeof raw}`,
    )
  }
  if (raw.schemaVersion !== 2) throw unsupportedVersion(raw.schemaVersion)
  if (
    !Array.isArray(raw.revisions) ||
    !Array.isArray(raw.approvals) ||
    !Array.isArray(raw.creations)
  ) {
    throw storeInvalid(
      `Scope plan file ${SCOPE_PLANS_FILE} is missing its record arrays`,
      'revisions, approvals and creations must each be arrays in the store envelope',
    )
  }
  const revisions = parseRecordArray('revision', raw.revisions, scopePlanRevisionSchema)
  const approvals = parseRecordArray('approval', raw.approvals, scopePlanApprovalSchema)
  const creations = parseRecordArray('creation', raw.creations, scopePlanCreationSchema)
  return {
    schemaVersion: 2,
    revisions: revisions.valid,
    approvals: approvals.valid,
    creations: creations.valid,
    quarantine: [...revisions.quarantine, ...approvals.quarantine, ...creations.quarantine],
  }
}

/** Build the JSON document written to disk, preserving quarantined raw records. */
export function scopePlanStoreDocument(store: ScopePlanStoreInput): Json {
  const revisions = store.revisions.map((revision) => scopePlanRevisionSchema.parse(revision))
  const approvals = store.approvals.map((approval) => scopePlanApprovalSchema.parse(approval))
  const creations = store.creations.map((creation) => scopePlanCreationSchema.parse(creation))
  const quarantine = store.quarantine ?? []
  const rawByKind = (kind: ScopePlanRecordKind): unknown[] =>
    quarantine.filter((entry) => entry.kind === kind).map((entry) => entry.raw)
  return asJson({
    schemaVersion: 2,
    revisions: [...revisions, ...rawByKind('revision')],
    approvals: [...approvals, ...rawByKind('approval')],
    creations: [...creations, ...rawByKind('creation')],
  })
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
    writeSync(fd, `${process.pid}\n`)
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

export function saveScopePlanStore(
  registryDir: string,
  store: ScopePlanStoreInput,
  options: ScopePlanStoreOptions = {},
): ScopePlanStore {
  const document = scopePlanStoreDocument(store)
  writeJsonAtomic(scopePlansPath(registryDir, options), document)
  return scopePlanStoreSchema.parse({
    schemaVersion: 2,
    revisions: store.revisions,
    approvals: store.approvals,
    creations: store.creations,
  })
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

/** Every plan id known in the store, including quarantined plans, sorted. */
export function knownPlanIds(store: ScopePlanStoreInput): string[] {
  return [
    ...new Set([
      ...store.revisions.map((revision) => revision.planId),
      ...store.approvals.map((approval) => approval.planId),
      ...store.creations.map((creation) => creation.planId),
      ...(store.quarantine ?? []).map((entry) => entry.planId),
    ]),
  ].sort()
}
