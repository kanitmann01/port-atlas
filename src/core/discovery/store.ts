import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DISCOVERY_FILE,
  type DiscoveryRecord,
  discoveryStoreSchema,
} from '../../shared/discovery.ts'
import { asJson } from '../../shared/json.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { writeJsonAtomic } from '../registry/write.ts'

/**
 * The tracked capability discovery store (`registry/discovery.json`, ticket
 * #212): every discovery record kept in run order, so historical records
 * stay readable when a later run adds another. The graph, items and features
 * stores are never touched here; discovery is a separate proposal record.
 */

function discoveryPath(registryDir: string): string {
  return join(registryDir, DISCOVERY_FILE)
}

function discoveryInvalid(message: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.discoveryInvalid,
    message,
    why,
    fix: 'Fix the discovery file so it matches the discovery schema, or remove it to start with no discovery records',
    preserved: 'nothing was changed',
  })
}

/** Read every stored discovery record, oldest first. Missing means empty. */
export function loadDiscoveryRecords(registryDir: string): DiscoveryRecord[] {
  const path = discoveryPath(registryDir)
  if (!existsSync(path)) return []
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw discoveryInvalid(
      `Discovery file ${DISCOVERY_FILE} is not valid JSON`,
      `${path} could not be parsed`,
    )
  }
  const parsed = discoveryStoreSchema.safeParse(raw)
  if (!parsed.success) {
    const why = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw discoveryInvalid(
      `Discovery file ${DISCOVERY_FILE} does not match the discovery schema`,
      why,
    )
  }
  return parsed.data.records
}

/** The newest stored discovery record, or null when none exists yet. */
export function latestDiscoveryRecord(registryDir: string): DiscoveryRecord | null {
  const records = loadDiscoveryRecords(registryDir)
  return records[records.length - 1] ?? null
}

/** Write the whole discovery store atomically, preserving record order. */
export function saveDiscoveryRecords(
  registryDir: string,
  records: readonly DiscoveryRecord[],
): DiscoveryRecord[] {
  const validated = discoveryStoreSchema.parse({
    schemaVersion: 1,
    records: [...records],
  })
  writeJsonAtomic(discoveryPath(registryDir), asJson(validated))
  return validated.records
}

/** Append one record, keeping every earlier record readable. */
export function appendDiscoveryRecord(
  registryDir: string,
  record: DiscoveryRecord,
): DiscoveryRecord[] {
  const existing = loadDiscoveryRecords(registryDir)
  if (existing.some((entry) => entry.runId === record.runId)) {
    throw discoveryInvalid(
      `Discovery run ${record.runId} is already recorded`,
      `registry/${DISCOVERY_FILE} holds a record with the same run id`,
    )
  }
  return saveDiscoveryRecords(registryDir, [...existing, record])
}

/** One record naming a capability id, newest first; null when none does. */
export function findCapabilityRecord(
  registryDir: string,
  capabilityId: string,
): { record: DiscoveryRecord; capabilityId: string } | null {
  const records = loadDiscoveryRecords(registryDir)
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]
    if (record === undefined) continue
    if (record.capabilities.some((capability) => capability.id === capabilityId)) {
      return { record, capabilityId }
    }
  }
  return null
}
