import { z } from 'zod'
import { parseNodeId } from '../shared/ids.ts'
import type { Json } from '../shared/json.ts'
import {
  type GenericProposal,
  type MappingConformanceEntry,
  type MappingContent,
  type MappingFlow,
  type MappingTrackedBy,
  mappingCompleteContentSchema,
  mappingConformanceSignature,
  mappingFlowSignature,
  mappingTrackedBySignature,
} from '../shared/proposal.ts'
import { PROOF_TIERS, type ProofTier } from '../shared/vocab.ts'
import { MAX_QUOTE_CHARS, type OntologyPair } from './ontology.ts'
import { type PlannedSlice, TARGET_EVIDENCE_UNAVAILABLE_REASON } from './planning.ts'

export {
  type MappingConformanceEntry,
  mappingConformanceEntrySchema,
  mappingConformanceSignature,
  mappingContentSchema,
  mappingFlowSignature,
  mappingTrackedBySignature,
} from '../shared/proposal.ts'

/**
 * What one cross-mapping slice must answer (ticket #18, issue #189): per-tier
 * conformance of exactly the new item against exactly its old item, one entry
 * for each of tier0, tier1, tier2 and tier3 (all four, each once), the
 * exceptions its excepted tiers claim, tracked_by hints to existing issues,
 * and usage flows as step trees. Usage flows document source behaviour only:
 * the schema refuses flow evidence from target future-goals documents
 * (decision D12), and no entry carries a parity value or a confidence:
 * confidence is never conformance.
 */
export const mappingAnswerSchema = mappingCompleteContentSchema
export type MappingAnswer = z.infer<typeof mappingAnswerSchema>

/** The JSON schema of the expected mapping answer, sent inside its bundle. */
export function mappingAnswerJsonSchema(): unknown {
  return z.toJSONSchema(mappingAnswerSchema)
}

/** The instruction one mapping slice receives, naming the configured pair. */
export function mappingInstruction(pair: OntologyPair = {}): string {
  const source = pair.sourceName ?? 'the source repository'
  const target = pair.targetName ?? 'the target repository'
  const sourceToken = pair.sourceName ?? '<source-repository>'
  const targetToken = pair.targetName ?? '<target-repository>'
  return [
    'You are cross-mapping for Port Atlas, a tool that tracks the port of',
    `${source} to ${target}.`,
    'Read only the pinned slices in this bundle: the old (source) slice and',
    'the new (target) slice for one port item. Edit nothing and run no code.',
    'For the one port item named in the bundle, propose one conformance entry',
    'for each of tier0, tier1, tier2 and tier3 (all four, each exactly once):',
    'matched, missing, or excepted, for exactly the new item against',
    'exactly its old item. An answer missing any tier is refused.',
    'Every entry names its source pointer (the old side)',
    'and, unless it is missing, its target pointer (the new side), plus at',
    'least one evidence pointer. An excepted entry also names an exception: the',
    'source behaviour, the target difference, and the reason; it carries no',
    'approver, because the owner approves exceptions later.',
    'Pointers that name graph nodes have the exact format',
    '<repository>:<Kind>/<local>: source pointers use the source token, for',
    `example ${sourceToken}:File/<path in this bundle>, ${sourceToken}:Symbol/<symbol name> and ${sourceToken}:Module/<module name>, copied from the nodeIndex section,`,
    `and target pointers use the target token, for example ${targetToken}:File/<path in this bundle> and ${targetToken}:Symbol/<symbol name>, copied from the targetNodeIndex section.`,
    'Copy node ids verbatim from those index sections, never invent one, and',
    'never use a bare file path as a node id.',
    'Every matched or excepted entry copies its target pointer verbatim',
    'from the targetNodeIndex section: the schema refuses a matched or',
    'excepted entry with no target pointer, so claim matched or excepted',
    'only for a target node the index actually names.',
    'When the targetNodeIndex section names both a source twin and a compiled',
    'twin with the same path stem (for example a .ts file beside its compiled',
    '.js output), prefer the source twin and cite it: name the .ts, .tsx, .mts',
    'or .cts node, never the compiled .js, .jsx, .mjs or .cjs twin, unless no',
    'source twin is named in the index.',
    'A tier whose layer was not extracted on either side (no nodes of that',
    'tier on the source side or on the target side, for example Tier 0 and',
    'Tier 1 on a library repository with no screens) is unavailable, not',
    'matched and not missing: record it excepted with the reason',
    '"tier not present in source/target extraction", naming its source',
    'pointer and a real target node copied verbatim from the',
    'targetNodeIndex section as its target pointer (the item File node',
    'when the index names one), or claim it matched with such a pointer',
    'and let the builder record the excepted handling. Never fabricate',
    'a matched or missing entry for an absent tier.',
    'When the targetNodeIndex section is empty, no entry may claim',
    'matched or excepted, because no real target pointer exists to',
    'copy: record every tier missing with no target pointer, and say',
    'in your rationale that the bundle carries no target nodes for',
    `this item (${TARGET_EVIDENCE_UNAVAILABLE_REASON}).`,
    'Target nodes linked automatically from deterministic counterpart facts',
    'are navigation candidates only: they are not conformance, not parity',
    'and not proof.',
    'Propose no parity value and no confidence: confidence is never',
    'conformance. Then propose tracked_by hints to existing issues, and usage',
    'flows as step trees. Usage flows document source behaviour only: read',
    'them from the source behaviour documents in the bundle, and never cite',
    'target future-goals documents as a source or as evidence.',
    'Answer with one JSON object that matches the output schema, and nothing',
    'else: no prose, no code fences.',
  ].join(' ')
}

/** The instruction with no pair named: the generic wording. */
export const MAPPING_INSTRUCTION = mappingInstruction()

export interface MappingTaskDefinition {
  instruction: string
  outputSchema: unknown
  vocabulary: { kinds: string[]; relations: string[] }
}

/**
 * Everything that defines the mapping task apart from the slice: the
 * instruction and the answer schema, and no floor vocabulary.
 */
export function mappingTaskDefinition(pair: OntologyPair = {}): MappingTaskDefinition {
  return {
    instruction: mappingInstruction(pair),
    outputSchema: mappingAnswerJsonSchema(),
    vocabulary: { kinds: [], relations: [] },
  }
}

export interface BuildMappingProposalInput {
  id: string
  runId: string
  slice: PlannedSlice
  answer: MappingAnswer
  createdAt: string
  /** Signatures a rejected mapping proposal already carries: never re-proposed. */
  excludedSignatures?: ReadonlySet<string> | undefined
}

/**
 * The recorded reason for a tier absent from an extraction (ticket #148):
 * a tier with no nodes on a side was never extracted there, so it is
 * excepted for that reason, never claimed matched or missing. The exact
 * phrase rides on the synthesized exception so Review and proof readers
 * meet the same words everywhere.
 *
 * Not-present tiers stay `excepted` (ticket #170 decision, no semantic
 * change): the conformance vocabulary has no unavailable outcome, and
 * `excepted` is the only outcome with a human waiver path. `matched`
 * would claim a position that was never extracted, and `missing` would
 * block Done forever with no approval route, since missing entries need
 * no target pointer and carry no exception to approve. Board consequence,
 * stated plainly: an excepted not-present tier blocks Done (status engine
 * `proofBlockers`, and board derive rule 2) until the owner approves the
 * recorded exception for that tier on the proof detail, where the reason
 * above says the tier was not extracted. A dedicated unavailable outcome
 * would instead let absent tiers pass with no human decision at all.
 * Agent-authored excepted entries carrying this reason on an unavailable
 * tier are normalized to the exact phrase in the builder loop below.
 */
export const UNAVAILABLE_TIER_REASON = 'tier not present in source/target extraction'

/** The synthesized exception texts for an unextracted tier (ticket #148 review, minor 16). */
export const UNAVAILABLE_SOURCE_BEHAVIOUR = 'source tier not extracted'
export const UNAVAILABLE_TARGET_DIFFERENCE = 'target tier not extracted'

/** One entry the builder coerced or dropped for an unavailable tier. */
export interface UnavailableTierNote {
  tier: MappingConformanceEntry['tier']
  fromOutcome: MappingConformanceEntry['outcome']
  /** `excepted` when downgraded in place, `dropped` when no target pointer existed to except against. */
  toOutcome: 'excepted' | 'dropped'
  /**
   * Why the tier was unavailable, when it is not the extraction absence
   * above: a slice whose target side carries no nodes for the item
   * (ticket #177) records TARGET_EVIDENCE_UNAVAILABLE_REASON here, so
   * the dropped missing claim names the empty target side instead of
   * reading as an unextracted tier.
   */
  reason?: string
}

/** One pointer dropped because it names no node in its side's slice index (ticket #158). */
export interface DroppedPointerNote {
  tier: MappingConformanceEntry['tier']
  side: 'source' | 'target'
  pointer: string
}

export interface BuiltMappingProposal {
  /** Null when every entry was already rejected: nothing is left to review. */
  proposal: GenericProposal | null
  /** How many entries the rejection memory dropped from this answer. */
  excluded: number
  /** Entries coerced or dropped because their tier was not extracted on a side. */
  unavailableTiers: UnavailableTierNote[]
  /**
   * Target pointers that name no node in the slice's target index:
   * dropped with their entry on every tier (ticket #158, previously
   * unavailable tiers only per ticket #148), never kept as matched or
   * excepted evidence.
   */
  fabricatedTargetPointers: Array<{ tier: MappingConformanceEntry['tier']; targetPointer: string }>
  /** Source pointers that name no node in the slice's source index, dropped with their entry. */
  fabricatedSourcePointers: Array<{ tier: MappingConformanceEntry['tier']; sourcePointer: string }>
  /**
   * Unified pointer-validation notes (ticket #158): every source or
   * target pointer absent from its complete slice index, with its tier.
   * Entries carrying one are dropped and reported here, never fabricated.
   */
  droppedPointers: DroppedPointerNote[]
  /**
   * Refusal detail when the answer did not satisfy the complete four-tier
   * answer schema (issue #189), or when drops (rejection memory, fabricated
   * pointers, unavailable or empty-target tiers) would leave fewer than all
   * four tiers: no proposal is built or written. Missing tiers and dropped
   * entries are reported, never padded or implicit missing.
   */
  answerRefusal?: { missingTiers: ProofTier[]; issues: string[] }
}

/** The tiers named by a raw answer, tolerating malformed shapes for refusals. */
function presentAnswerTiers(answer: unknown): Set<string> {
  const tiers = new Set<string>()
  if (typeof answer !== 'object' || answer === null) return tiers
  const conformance = (answer as { conformance?: unknown }).conformance
  if (!Array.isArray(conformance)) return tiers
  for (const entry of conformance) {
    if (typeof entry !== 'object' || entry === null) continue
    const tier = (entry as { tier?: unknown }).tier
    if (typeof tier === 'string') tiers.add(tier)
  }
  return tiers
}

/**
 * Assemble the pending `ports_to` proposal for one validated mapping answer.
 * Entries a rejected proposal already carries (by signature) are dropped, so
 * a later run does not propose them again. Entries for tiers the slice
 * reports as not extracted on a side are downgraded or dropped per the
 * unavailable-tier handling in the loop below (ticket #148). The proposal
 * carries no parity and no confidence: accepting it records conformance only
 * (ticket #18).
 */
export function buildMappingProposal(input: BuildMappingProposalInput): BuiltMappingProposal {
  // Builder-level refusal (issue #189) in addition to the answer parser's
  // schema validation: no caller can turn an incomplete answer (a tier
  // absent, duplicated, or otherwise invalid) into a written proposal.
  const answerCheck = mappingAnswerSchema.safeParse(input.answer)
  if (!answerCheck.success) {
    const present = presentAnswerTiers(input.answer)
    const missingTiers = PROOF_TIERS.filter((tier) => !present.has(tier))
    return {
      proposal: null,
      excluded: 0,
      unavailableTiers: [],
      fabricatedTargetPointers: [],
      fabricatedSourcePointers: [],
      droppedPointers: [],
      answerRefusal: {
        missingTiers,
        issues: answerCheck.error.issues.map(
          (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
        ),
      },
    }
  }
  const excludedSet = input.excludedSignatures ?? new Set<string>()
  const itemId = input.answer.itemId
  const availability = input.slice.tierAvailability
  const tierUnavailable = (tier: MappingConformanceEntry['tier']): boolean => {
    if (availability === undefined) return false
    if (!availability.source.includes(tier)) return true
    return availability.target !== undefined && !availability.target.includes(tier)
  }
  // Pointer validation (ticket #158, extending ticket #148): a pointer
  // is fabricated when it parses as a node id but its side's (complete)
  // slice index and node cover do not contain it. This judges every tier,
  // including direct-excepted entries on unavailable tiers. Pointers that
  // are not node ids, and indexes the cap truncated (omitted > 0), are not
  // judged here: absence from a partial index proves nothing.
  const targetIndex = input.slice.targetNodeIndex
  const sourceIndex = input.slice.nodeIndex
  // An empty target side (ticket #177): the slice names the absence
  // itself, or its complete target index is empty. A `missing` claim
  // recorded against it proves nothing about the tier (no target node
  // was ever offered to copy), so it is dropped below with this named
  // reason instead of being recorded as missing.
  const targetEvidenceUnavailable =
    input.slice.targetEvidenceUnavailable ??
    (targetIndex !== undefined && targetIndex.ids.length === 0 && targetIndex.omitted === 0
      ? TARGET_EVIDENCE_UNAVAILABLE_REASON
      : undefined)
  const pointerFabricated = (pointer: string | undefined, index: typeof targetIndex): boolean => {
    if (pointer === undefined || index === undefined || index.omitted > 0) return false
    const parsed = parseNodeId(pointer)
    if (parsed === null || parsed.repo === 'item') return false
    return !index.ids.includes(pointer) && !input.slice.nodeIds.includes(pointer)
  }
  let excluded = 0
  const excludedConformanceTiers: ProofTier[] = []
  const conformance: MappingConformanceEntry[] = []
  const unavailableTiers: UnavailableTierNote[] = []
  const fabricatedTargetPointers: BuiltMappingProposal['fabricatedTargetPointers'] = []
  const fabricatedSourcePointers: BuiltMappingProposal['fabricatedSourcePointers'] = []
  const droppedPointers: DroppedPointerNote[] = []
  type ExceptionRecord = NonNullable<MappingContent['exceptions']>[number]
  const synthesizedExceptions = new Map<MappingConformanceEntry['tier'], ExceptionRecord>()
  const normalizedExceptions = new Map<MappingConformanceEntry['tier'], ExceptionRecord>()
  for (const entry of input.answer.conformance) {
    if (excludedSet.has(mappingConformanceSignature(itemId, entry))) {
      excluded += 1
      excludedConformanceTiers.push(entry.tier)
      continue
    }
    // Pointer validation on every tier (ticket #158): a fabricated source
    // or target pointer drops the whole entry, reported in droppedPointers
    // (and the legacy fabricated arrays), never silently kept as evidence.
    // On an unavailable tier the drop is also an unavailableTiers note.
    const absentSource = pointerFabricated(entry.sourcePointer, sourceIndex)
    const absentTarget = pointerFabricated(entry.targetPointer, targetIndex)
    if (absentSource || absentTarget) {
      if (absentSource) {
        droppedPointers.push({ tier: entry.tier, side: 'source', pointer: entry.sourcePointer })
        fabricatedSourcePointers.push({ tier: entry.tier, sourcePointer: entry.sourcePointer })
      }
      if (absentTarget && entry.targetPointer !== undefined) {
        droppedPointers.push({ tier: entry.tier, side: 'target', pointer: entry.targetPointer })
        fabricatedTargetPointers.push({ tier: entry.tier, targetPointer: entry.targetPointer })
      }
      if (tierUnavailable(entry.tier)) {
        unavailableTiers.push({
          tier: entry.tier,
          fromOutcome: entry.outcome,
          toOutcome: 'dropped',
        })
      }
      continue
    }
    // Reason precedence (ticket #181): a pointer-less missing claim on a
    // tier that is both unextracted and on an empty target side drops with
    // the empty-target reason, the more specific absence (the slice
    // offered no target node to copy at all), never the extraction reason.
    // The outcome is dropped either way; only the recorded reason differs.
    // Claims carrying a target pointer keep the unavailable-tier handling
    // below, which is the branch that can except against that pointer.
    if (
      entry.outcome === 'missing' &&
      entry.targetPointer === undefined &&
      targetEvidenceUnavailable !== undefined
    ) {
      unavailableTiers.push({
        tier: entry.tier,
        fromOutcome: entry.outcome,
        toOutcome: 'dropped',
        reason: targetEvidenceUnavailable,
      })
      continue
    }
    // Unavailable tiers (ticket #148): a matched or missing claim for a
    // tier extracted on neither side is never kept as written. The chosen
    // handling is downgrade in place to excepted with a synthesized
    // exception recording UNAVAILABLE_TIER_REASON (the proposal stays
    // pending for the owner, and excepted still needs owner approval
    // before it can count toward Done). A missing entry with no target
    // pointer has nothing to except against, so it is dropped and
    // reported in unavailableTiers instead of being fabricated. An
    // already-excepted entry on an unavailable tier keeps its pointers
    // and evidence, with its exception reason normalized to the exact
    // UNAVAILABLE_TIER_REASON (ticket #148 review, minor 17).
    if (tierUnavailable(entry.tier)) {
      if (entry.outcome === 'excepted') {
        const agentException = (input.answer.exceptions ?? []).find(
          (exception) => exception.tier === entry.tier,
        )
        normalizedExceptions.set(
          entry.tier,
          agentException === undefined
            ? {
                tier: entry.tier,
                sourceBehaviour: UNAVAILABLE_SOURCE_BEHAVIOUR,
                targetDifference: UNAVAILABLE_TARGET_DIFFERENCE,
                reason: UNAVAILABLE_TIER_REASON,
              }
            : { ...agentException, reason: UNAVAILABLE_TIER_REASON },
        )
        conformance.push({ ...entry, evidence: [...entry.evidence] })
        continue
      }
      if (entry.outcome === 'matched' || entry.targetPointer !== undefined) {
        unavailableTiers.push({
          tier: entry.tier,
          fromOutcome: entry.outcome,
          toOutcome: 'excepted',
        })
        synthesizedExceptions.set(entry.tier, {
          tier: entry.tier,
          sourceBehaviour: UNAVAILABLE_SOURCE_BEHAVIOUR,
          targetDifference: UNAVAILABLE_TARGET_DIFFERENCE,
          reason: UNAVAILABLE_TIER_REASON,
        })
        conformance.push({ ...entry, outcome: 'excepted', evidence: [...entry.evidence] })
        continue
      }
      unavailableTiers.push({ tier: entry.tier, fromOutcome: entry.outcome, toOutcome: 'dropped' })
      continue
    }
    // Empty target side (ticket #177): a missing claim against a slice
    // that offered no target node is dropped with the named reason, so
    // an empty bundle never lands as recorded tier missing. Pointer-less
    // missing claims already dropped above with this reason (ticket #181
    // precedence); this branch keeps the same handling for a missing
    // claim that carries a pointer on an available tier. Matched
    // and excepted entries cannot carry a real pointer on such a slice
    // either; pointer validation above already dropped any invented
    // one, and the schema refuses pointer-less ones before this point.
    if (entry.outcome === 'missing' && targetEvidenceUnavailable !== undefined) {
      unavailableTiers.push({
        tier: entry.tier,
        fromOutcome: entry.outcome,
        toOutcome: 'dropped',
        reason: targetEvidenceUnavailable,
      })
      continue
    }
    conformance.push({ ...entry, evidence: [...entry.evidence] })
  }
  const keptTiers = new Set(conformance.map((entry) => entry.tier))
  const exceptions = [
    ...(input.answer.exceptions ?? []).filter(
      (exception) =>
        keptTiers.has(exception.tier) &&
        !synthesizedExceptions.has(exception.tier) &&
        !normalizedExceptions.has(exception.tier),
    ),
    ...[...synthesizedExceptions.values()].filter((exception) => keptTiers.has(exception.tier)),
    ...[...normalizedExceptions.values()].filter((exception) => keptTiers.has(exception.tier)),
  ]
  const trackedBy: MappingTrackedBy[] = []
  for (const hint of input.answer.trackedBy ?? []) {
    if (excludedSet.has(mappingTrackedBySignature(itemId, hint))) {
      excluded += 1
      continue
    }
    trackedBy.push({ ...hint })
  }
  const flows: MappingFlow[] = []
  for (const flow of input.answer.flows ?? []) {
    if (excludedSet.has(mappingFlowSignature(itemId, flow))) {
      excluded += 1
      continue
    }
    flows.push({
      ...flow,
      steps: flow.steps.map((step) => ({ ...step, evidence: { ...step.evidence } })),
    })
  }
  // Review-visible trace of drop handling (tickets #148, #158 review): the
  // refusal and the proposal rationale carry what was downgraded or dropped,
  // so a dropped entry is never silent in the run report or Review.
  const traceParts = [
    ...unavailableTiers.map(
      (note) =>
        `${note.tier} ${note.fromOutcome}->${note.toOutcome} (${note.reason ?? UNAVAILABLE_TIER_REASON})`,
    ),
    ...fabricatedTargetPointers.map(
      (fabricated) =>
        `${fabricated.tier} fabricated target pointer dropped: ${fabricated.targetPointer}`,
    ),
    ...fabricatedSourcePointers.map(
      (fabricated) =>
        `${fabricated.tier} fabricated source pointer dropped: ${fabricated.sourcePointer}`,
    ),
  ]
  const missingTiers = PROOF_TIERS.filter((tier) => !keptTiers.has(tier))
  if (missingTiers.length > 0) {
    const issues = [
      `Incomplete mapping proposal after drops: missing ${missingTiers.join(', ')} conformance entries`,
      ...excludedConformanceTiers.map((tier) => `rejection memory excluded the ${tier} entry`),
      ...traceParts.map((part) => `dropped entry: ${part}`),
    ]
    return {
      proposal: null,
      excluded,
      unavailableTiers,
      fabricatedTargetPointers,
      fabricatedSourcePointers,
      droppedPointers,
      answerRefusal: { missingTiers, issues },
    }
  }
  // The strict content schema re-validates the complete result (issue #189):
  // explicit drops that removed a tier were refused above, never padded.
  const exceptedKept = conformance.some((entry) => entry.outcome === 'excepted')
  const keptExceptions = exceptedKept ? exceptions : []
  const content = mappingCompleteContentSchema.parse({
    itemId,
    conformance,
    ...(keptExceptions.length > 0 ? { exceptions: keptExceptions } : {}),
    ...(trackedBy.length > 0 ? { trackedBy } : {}),
    ...(flows.length > 0 ? { flows } : {}),
    ...(input.answer.rationale === undefined ? {} : { rationale: input.answer.rationale }),
  } satisfies MappingContent)
  const sourceEvidence = [
    input.slice.key,
    ...input.slice.nodeIds,
    ...input.slice.files.map((file) => file.path),
    ...conformance.map((entry) => entry.sourcePointer),
    ...conformance.flatMap((entry) => entry.evidence),
    ...flows.flatMap((flow) =>
      flow.steps.map(
        (step) =>
          `${step.evidence.repository}:${step.evidence.path}:${step.evidence.startLine}-${step.evidence.endLine}`,
      ),
    ),
  ]
  const targetEvidence = [
    ...(input.slice.targetFiles ?? []).map((file) => file.path),
    ...conformance.flatMap((entry) =>
      entry.targetPointer === undefined ? [] : [entry.targetPointer],
    ),
    ...trackedBy.map((hint) => `${hint.kind}#${hint.number}`),
  ]
  const rationale =
    traceParts.length === 0
      ? (input.answer.rationale ?? '')
      : [input.answer.rationale ?? '', `Unavailable-tier handling: ${traceParts.join('; ')}`]
          .filter((part) => part !== '')
          .join('\n')
  return {
    proposal: {
      schemaVersion: 1,
      id: input.id,
      kind: 'ports_to',
      runId: input.runId,
      item: itemId,
      title: `Cross-mapping for ${itemId}`,
      sourceEvidence: [...new Set(sourceEvidence)],
      targetEvidence: [...new Set(targetEvidence)],
      rationale,
      content: content as unknown as Json,
      quotedExcerpts: input.slice.files.map((file) => file.text.slice(0, MAX_QUOTE_CHARS)),
      targetQuotedExcerpts: (input.slice.targetFiles ?? []).map((file) =>
        file.text.slice(0, MAX_QUOTE_CHARS),
      ),
      decision: 'pending',
      createdAt: input.createdAt,
    },
    excluded,
    unavailableTiers,
    fabricatedTargetPointers,
    fabricatedSourcePointers,
    droppedPointers,
  }
}
