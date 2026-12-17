import type { GateRecord, Node, PortItem } from '../../shared/contracts.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { loadPortItems, savePortItem } from './items.ts'

/**
 * Deterministic seeding of port items from Tier 0 capabilities (ticket #120).
 *
 * One item per Tier 0 Capability node of the configured SOURCE repository in
 * the current graph build, in node id order. The source repository name comes
 * from workspace settings (the caller resolves it by role), never from a
 * built-in pair, and target or shared capabilities are never seeded.
 *
 * A capability counts as Tier 0 the way the Port map tiers it: a Capability
 * node whose `tier` prop is absent or `tier0` (the tier pass writes `tier0`
 * on every capability it adds). An explicit different tier prop is not
 * seeded.
 *
 * Ids are allocated from the maximum numeric suffix among existing items
 * plus one, padded to at least three digits, so an id is never reused.
 * Seeding is idempotent: a capability already named in some item's
 * `sourceNodeIds` is skipped and reported, never duplicated.
 *
 * The unknown-fallback bucket is never seeded: the capability the tier pass
 * mints for screens whose address has no section segment (`unknown: true`,
 * section `unknown`, label `Unknown section`) is a no-section bucket, not a
 * capability, so it is skipped and reported with reason `unknown-bucket`.
 *
 * Refusals write nothing: no current graph build (`capabilities: null`,
 * resolved by the caller from the graph store) and a build with no source
 * Tier 0 capabilities both refuse with a code before any item is written.
 * An invalid stored item refuses through the registry loader, also before
 * anything is written.
 */
/** Why a source Tier 0 capability was skipped instead of seeded. */
export type SeedTier0SkipReason = 'already-covered' | 'unknown-bucket'

/** One skipped source capability, named with the reason it was skipped. */
export interface SeedTier0Skip {
  nodeId: string
  reason: SeedTier0SkipReason
}

export interface SeedTier0Result {
  /** Ids of the items this call created, in allocation order. */
  createdIds: string[]
  /**
   * Source capabilities this call did not seed, in node order, each with
   * its reason: `already-covered` when an item already traces to it, and
   * `unknown-bucket` for the no-section unknown fallback bucket.
   */
  skipped: SeedTier0Skip[]
  /** The configured source repository name the capabilities came from. */
  sourceRepo: string
}

export interface SeedTier0Input {
  registryDir: string
  /** The configured source repository name (role `source` in settings). */
  sourceRepo: string
  /**
   * The Capability nodes of the current build, or null when there is no
   * current build. The caller lists them from the graph store, so this
   * service stays testable over fixture nodes at the core seam.
   */
  capabilities: readonly Node[] | null
  /** True when a validation-classified workspace simulation seeds the items. */
  validationOnly?: boolean | undefined
  gateRecord?: GateRecord | undefined
}

function isTier0Capability(node: Node, sourceRepo: string): boolean {
  if (node.repo !== sourceRepo || node.kind !== 'Capability') return false
  return node.props.tier === undefined || node.props.tier === 'tier0'
}

function tier0Candidates(capabilities: readonly Node[], sourceRepo: string): Node[] {
  const seen = new Set<string>()
  const candidates: Node[] = []
  for (const node of capabilities) {
    if (!isTier0Capability(node, sourceRepo) || seen.has(node.id)) continue
    seen.add(node.id)
    candidates.push(node)
  }
  candidates.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return candidates
}

/**
 * The unknown-fallback bucket: the capability minted for screens whose
 * address has no section segment. The tier pass marks it three ways at
 * once (`unknown: true`, section `unknown`, label `Unknown section`); any
 * one of them means no-section bucket, never a seedable capability.
 */
function isUnknownBucket(node: Node): boolean {
  return (
    node.props.unknown === true ||
    node.props.section === 'unknown' ||
    node.label === 'Unknown section'
  )
}

/**
 * The next item number after the highest existing one: ids are allocated
 * from the maximum numeric suffix plus one, so an id is never reused.
 * Shared by migration unit derivation, which allocates the same way
 * (mining acceptance allocates discovered feature ids instead, ticket #146).
 */
export function nextItemNumber(items: readonly PortItem[]): number {
  let highest = 0
  for (const item of items) {
    const match = /^F-(\d+)$/.exec(item.id)
    if (match !== null) highest = Math.max(highest, Number(match[1]))
  }
  return highest + 1
}

function seededItem(
  id: string,
  node: Node,
  provenance: { validationOnly?: boolean | undefined; gateRecord?: GateRecord | undefined } = {},
): PortItem {
  const section = typeof node.props.section === 'string' ? node.props.section.trim() : ''
  const title = node.label.trim() === '' ? node.id : node.label
  return {
    schemaVersion: 1,
    id,
    title,
    area: section === '' ? title : section,
    parity: 'none',
    sourceNodeIds: [node.id],
    links: [],
    tickets: [],
    ...(provenance.validationOnly === true ? { validationOnly: true } : {}),
    ...(provenance.gateRecord === undefined ? {} : { gateRecord: provenance.gateRecord }),
  }
}

/** Seed one port item per source Tier 0 capability, skipping covered ones. */
export function seedTier0Items(input: SeedTier0Input): SeedTier0Result {
  if (input.capabilities === null) {
    throw new AtlasError({
      code: ATLAS_CODES.noBuild,
      message: 'No graph build to seed items from',
      why: 'There is no current graph build, so there are no Tier 0 capabilities to seed from',
      fix: 'Build the graph first, then create items from Tier 0 capabilities',
      preserved: 'nothing was changed: no items were written',
    })
  }
  const candidates = tier0Candidates(input.capabilities, input.sourceRepo)
  if (candidates.length === 0) {
    throw new AtlasError({
      code: ATLAS_CODES.itemSeedEmpty,
      message: `No Tier 0 capabilities for source repository ${input.sourceRepo}`,
      why: `The current build holds no Capability node of ${input.sourceRepo} at Tier 0`,
      fix: 'Rebuild the graph so the source capabilities are extracted, then retry seeding',
      preserved: 'nothing was changed: no items were written',
    })
  }
  const existing = loadPortItems(input.registryDir)
  const covered = new Set(existing.flatMap((item) => item.sourceNodeIds))
  let next = nextItemNumber(existing)
  const createdIds: string[] = []
  const skipped: SeedTier0Skip[] = []
  for (const node of candidates) {
    if (isUnknownBucket(node)) {
      skipped.push({ nodeId: node.id, reason: 'unknown-bucket' })
      continue
    }
    if (covered.has(node.id)) {
      skipped.push({ nodeId: node.id, reason: 'already-covered' })
      continue
    }
    const id = `F-${String(next).padStart(3, '0')}`
    next += 1
    savePortItem(
      input.registryDir,
      seededItem(id, node, {
        validationOnly: input.validationOnly,
        gateRecord: input.gateRecord,
      }),
    )
    covered.add(node.id)
    createdIds.push(id)
  }
  return { createdIds, skipped, sourceRepo: input.sourceRepo }
}
