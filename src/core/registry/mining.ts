import {
  type GenericProposal,
  type MinedContent,
  type MinedEntry,
  minedContentSchema,
  minedEntrySignature,
} from '../../shared/proposal.ts'
import type { EventLog } from '../events/log.ts'
import { effectiveDecision, loadProposals, recordedDecisions } from '../review/queue.ts'
import { loadPortItems, savePortItem } from './items.ts'
import { nextItemNumber } from './seed.ts'

/**
 * Mining acceptance (ticket #14): accepting a mined feature proposal in
 * Review creates one registry item per entry, through the same loader and
 * saver Tier 0 seeding uses. Ids come from the maximum existing suffix plus
 * one, padded to at least three digits, so an id is never reused. Each item
 * is one file with sorted keys, carrying its tier pointer, its evidence
 * pointers and its source node ids, so each source node traces one-to-one
 * to exactly one new item within its tier (ticket #146): the tiers are
 * separate ontologies, so a Tier 0 feature claiming a symbol does not
 * consume that symbol for a Tier 2 code-connection entry about it.
 *
 * Two skips are reported, never duplicated:
 * - `already-covered`: every source node id of the entry already traces to
 *   an existing item at the entry's own tier (including a deterministic
 *   Tier 0 seeded capability from ticket #120), so the entry is not created
 *   again. A partial overlap, or an overlap at a different tier, still
 *   creates the item: nodes naturally participate in several features.
 * - `unknown-bucket`: the no-section unknown fallback bucket, excluded the
 *   way seeding excludes it (the `unknown` capability, an `unknown` area,
 *   or an `Unknown section` title).
 *
 * Confidence stays on the proposal as triage colour: accepting an entry
 * creates a plain item with parity `none` and no proof, so it confers no
 * acceptance of behaviour and no Done. Criteria drafting and the advisor
 * gate follow mining; mining acceptance alone starts no porting.
 *
 * A `feature` proposal whose content is not mined entries (the generic
 * fixtures other callers write) is not mined content: it creates nothing
 * and reports `mined: false`, so its Review behaviour is unchanged.
 */
export type MinedSkipReason = 'already-covered' | 'unknown-bucket'

export interface MinedSkip {
  title: string
  sourceNodeIds: string[]
  reason: MinedSkipReason
}

export interface MinedAcceptanceResult {
  mined: boolean
  /** Ids of the items this call created, in allocation order. */
  createdIds: string[]
  /** Entries this call did not create, each with its reason. */
  skipped: MinedSkip[]
}

/** The mined entries of a feature proposal, or null when it carries none. */
export function minedEntriesOf(proposal: GenericProposal): MinedContent | null {
  if (proposal.kind !== 'feature') return null
  const parsed = minedContentSchema.safeParse(proposal.content)
  return parsed.success ? parsed.data : null
}

function isUnknownBucketEntry(entry: MinedEntry): boolean {
  if (entry.title.trim().toLowerCase() === 'unknown section') return true
  if (entry.area.trim().toLowerCase() === 'unknown') return true
  return entry.sourceNodeIds.some((nodeId) => {
    const local = nodeId.slice(nodeId.indexOf(':') + 1)
    return local === 'Capability/unknown'
  })
}

export interface AcceptMinedInput {
  registryDir: string
  proposal: GenericProposal
}

const ALL_TIERS = ['tier0', 'tier1', 'tier2', 'tier3'] as const

/**
 * Coverage keys for existing items, one per (tier, node id) pair the item
 * already traces at. An item's tiers come from its tier pointers; an item
 * without pointers (written by older paths) conservatively covers its
 * nodes at every tier, preserving the pre-#146 dedupe for it.
 */
function coveredKeysOf(items: ReturnType<typeof loadPortItems>): Set<string> {
  const covered = new Set<string>()
  for (const item of items) {
    const tiers =
      item.tierPointers !== undefined && item.tierPointers.length > 0
        ? [...new Set(item.tierPointers.map((pointer) => pointer.tier))]
        : ALL_TIERS
    for (const tier of tiers) {
      for (const nodeId of item.sourceNodeIds) covered.add(`${tier}:${nodeId}`)
    }
  }
  return covered
}

/** Create one registry item per mined entry, skipping covered and bucket ones. */
export function acceptMinedProposal(input: AcceptMinedInput): MinedAcceptanceResult {
  const content = minedEntriesOf(input.proposal)
  if (content === null) return { mined: false, createdIds: [], skipped: [] }
  const existing = loadPortItems(input.registryDir)
  const covered = coveredKeysOf(existing)
  let next = nextItemNumber(existing)
  const createdIds: string[] = []
  const skipped: MinedSkip[] = []
  for (const entry of content.entries) {
    if (isUnknownBucketEntry(entry)) {
      skipped.push({
        title: entry.title,
        sourceNodeIds: [...entry.sourceNodeIds],
        reason: 'unknown-bucket',
      })
      continue
    }
    if (
      entry.sourceNodeIds.length > 0 &&
      entry.sourceNodeIds.every((nodeId) => covered.has(`${entry.tier}:${nodeId}`))
    ) {
      skipped.push({
        title: entry.title,
        sourceNodeIds: [...entry.sourceNodeIds],
        reason: 'already-covered',
      })
      continue
    }
    const id = `F-${String(next).padStart(3, '0')}`
    next += 1
    savePortItem(input.registryDir, {
      schemaVersion: 1,
      id,
      title: entry.title,
      area: entry.area,
      parity: 'none',
      sourceNodeIds: [...entry.sourceNodeIds],
      tierPointers: [
        {
          tier: entry.tier,
          pointer: entry.evidence[0] as string,
          sourceNodeId: entry.sourceNodeIds[0],
        },
      ],
      evidence: [...entry.evidence],
      links: [],
      tickets: [],
    })
    for (const nodeId of entry.sourceNodeIds) covered.add(`${entry.tier}:${nodeId}`)
    createdIds.push(id)
  }
  return { mined: true, createdIds, skipped }
}

export interface RejectedMiningOptions {
  cacheDir: string
  eventLog: EventLog
}

/**
 * The signatures of mined entries a rejected feature proposal carries. The
 * rejected proposal file (with its decision, and the owner's note as its
 * reason) and the event log are the record: a later mining run excludes
 * these signatures, so it does not propose a rejected entry again.
 */
export function rejectedMiningSignatures(options: RejectedMiningOptions): Set<string> {
  const decisions = recordedDecisions(options.eventLog)
  const signatures = new Set<string>()
  for (const stored of loadProposals(options.cacheDir)) {
    const proposal = stored.proposal
    if (proposal.kind !== 'feature') continue
    if (effectiveDecision(proposal, decisions) !== 'rejected') continue
    const content = minedEntriesOf(proposal)
    if (content === null) continue
    for (const entry of content.entries) signatures.add(minedEntrySignature(entry))
  }
  return signatures
}
