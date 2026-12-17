import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PortItem } from '../../shared/contracts.ts'
import { asJson } from '../../shared/json.ts'
import {
  type DiscoveredFeature,
  type FeaturesRecord,
  featuresRecordSchema,
} from '../../shared/proposal.ts'
import { absorptionOptionsForRegistry } from '../board/registry-blockers.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { isSkippedByEngineRules } from '../status/engine.ts'
import { writeJsonAtomic } from './write.ts'

/**
 * The discovered-features store (ticket #146): one tracked record,
 * `registry/features.json`, holding every mined entry the owner accepted in
 * Review. The single-file pattern follows the queue and checklist records:
 * a missing file reads as empty, a corrupt or schema-breaking file (bad
 * JSON, a broken entry, duplicate ids or signatures) is refused by name,
 * and every write is one atomic validated file replacement.
 *
 * Features are discovery, not work: accepting a mined proposal writes
 * features here and creates no port items, no queue entries and no board
 * cards. Executable migration units are derived from a later owner
 * selection (see derive-units.ts), and {@link featureCoverage} reports how
 * far the non-skipped port items already cover each feature's nodes.
 */

/** The tracked discovered-features file inside the registry folder. */
export const FEATURES_FILE = 'features.json'

function featuresPath(registryDir: string): string {
  return join(registryDir, FEATURES_FILE)
}

/**
 * The tracked discovered-features record. A missing file is an empty
 * record, not an error; a corrupt or schema-breaking file is refused by
 * name.
 */
export function loadFeatures(
  registryDir: string,
  options: { includeValidationOnly?: boolean } = {},
): DiscoveredFeature[] {
  const path = featuresPath(registryDir)
  if (!existsSync(path)) return []
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new AtlasError({
      code: ATLAS_CODES.featuresInvalid,
      message: `Features file ${FEATURES_FILE} is not valid JSON`,
      why: `${path} could not be parsed`,
      fix: 'Fix the JSON in the features file, or remove it to start with no discovered features',
      preserved: 'nothing was changed',
    })
  }
  const parsed = featuresRecordSchema.safeParse(raw)
  if (!parsed.success) {
    const why = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw new AtlasError({
      code: ATLAS_CODES.featuresInvalid,
      message: `Features file ${FEATURES_FILE} does not match the features schema`,
      why,
      fix: 'Fix the features file so it matches the discovered feature schema, or remove it',
      preserved: 'nothing was changed',
    })
  }
  return options.includeValidationOnly === true
    ? parsed.data.entries
    : parsed.data.entries.filter((entry) => entry.validationOnly !== true)
}

/** Write the whole discovered-features record through the one atomic writer. */
export function saveFeatures(
  registryDir: string,
  entries: readonly DiscoveredFeature[],
): DiscoveredFeature[] {
  const validated: FeaturesRecord = featuresRecordSchema.parse({
    schemaVersion: 1,
    entries: [...entries],
  })
  writeJsonAtomic(featuresPath(registryDir), asJson(validated))
  return validated.entries
}

/**
 * The next discovered feature number after the highest existing one: ids
 * are allocated from the maximum numeric suffix plus one, padded to at
 * least three digits, so an id is never reused.
 */
export function nextFeatureNumber(features: readonly DiscoveredFeature[]): number {
  let highest = 0
  for (const feature of features) {
    const match = /^DF-(\d+)$/.exec(feature.id)
    if (match !== null) highest = Math.max(highest, Number(match[1]))
  }
  return highest + 1
}

/** Whether one discovered feature's nodes are covered by port items. */
export type FeatureCoverageStatus = 'covered' | 'partially-covered' | 'uncovered'

/** One feature's coverage against the port items that own its nodes. */
export interface FeatureCoverage {
  featureId: string
  status: FeatureCoverageStatus
  coveredNodeIds: string[]
  uncoveredNodeIds: string[]
}

/**
 * How far the port items cover each discovered feature: a feature is
 * covered when every one of its nodes sits in some non-skipped item's
 * source nodes, partially covered when some do, and uncovered when none
 * do. Skipped items release their nodes, so they cover nothing. Here
 * "skipped" means the parts of the engine rules decidable from the item
 * alone (parity replaced, or decision references): the not-planned-ticket
 * rule needs synced ticket facts, which this pure helper does not load
 * (the same known gap as the item-read derivation). Pure over its inputs,
 * in feature order.
 */
export function featureCoverage(
  features: readonly DiscoveredFeature[],
  items: readonly PortItem[],
  registryDir?: string,
): FeatureCoverage[] {
  const skipOptions =
    registryDir === undefined
      ? { absorptionItems: items }
      : absorptionOptionsForRegistry(registryDir, items)
  const covered = new Set<string>()
  for (const item of items) {
    if (item.absorbedBy !== undefined && registryDir === undefined) continue
    if (isSkippedByEngineRules(item, [], skipOptions)) continue
    for (const nodeId of item.sourceNodeIds) covered.add(nodeId)
  }
  return features
    .filter((feature) => feature.validationOnly !== true)
    .map((feature) => {
      const coveredNodeIds = feature.sourceNodeIds.filter((nodeId) => covered.has(nodeId))
      const uncoveredNodeIds = feature.sourceNodeIds.filter((nodeId) => !covered.has(nodeId))
      const status: FeatureCoverageStatus =
        uncoveredNodeIds.length === 0
          ? 'covered'
          : coveredNodeIds.length === 0
            ? 'uncovered'
            : 'partially-covered'
      return { featureId: feature.id, status, coveredNodeIds, uncoveredNodeIds }
    })
}
