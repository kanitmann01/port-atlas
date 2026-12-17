import { z } from 'zod'
import { makeMappingEvidenceRecord } from '../core/evidence-grounding.ts'
import type { MappingEvidenceRecord } from '../shared/contracts.ts'
import {
  type EvidenceAvailabilityContext,
  type EvidenceFileFact,
  matchEvidencePointer,
  normalizeEvidencePath,
} from '../shared/evidence.ts'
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
import { isRepositoryToken } from '../shared/repos.ts'
import {
  EXTRACTION_GAP_REASON,
  isLegacyExtractionGapException,
  isSpecificExtractionReason,
  PROOF_TIERS,
  type ProofTier,
} from '../shared/vocab.ts'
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
 * What one cross-mapping slice must answer (ticket #18, issue #189, decision
 * D35): per-tier conformance of exactly the new item against exactly its old
 * item, one entry for each of tier0, tier1, tier2 and tier3 (all four, each
 * once), using the six distinct outcomes (matched, mismatched,
 * genuinely-not-applicable, extraction-unavailable, missing, excepted), the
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
    'for each of tier0, tier1, tier2 and tier3 (all four, each exactly once).',
    'Each entry uses exactly one of six outcomes: matched, mismatched,',
    'genuinely-not-applicable, extraction-unavailable, missing, or excepted,',
    'for exactly the new item against exactly its old item. An answer missing',
    'any tier is refused.',
    'Every entry names its source pointer (the old side), a rationale when',
    'required, and at least one evidence pointer.',
    'A matched, mismatched or excepted entry names its target pointer (the',
    'new side), copied verbatim from the targetNodeIndex section; those three',
    'outcomes are refused with no target pointer, so claim them only for a',
    'target node the index actually names. Missing, genuinely-not-applicable',
    'and extraction-unavailable entries claim no target position and need no',
    'target pointer.',
    'An excepted entry also names an exception: the source behaviour, the',
    'target difference, and the reason; it carries no approver, because the',
    'owner approves exceptions later.',
    'An exception is an explicit owner decision, never a default for absence',
    'or for a tier that could not be extracted.',
    'genuinely-not-applicable requires structured support, never a free-text',
    'rationale: include a structured "inapplicability" object whose "basis" matches the',
    'tier ("no-capability-layer" for tier0, "no-component-layer" for tier1,',
    '"no-connection-layer" for tier2, "no-data-point-layer" for tier3) and',
    'whose "evidence" names at least one concrete pointer listed in this',
    'bundle (a slice file path or an id from nodeIndex or targetNodeIndex;',
    'invented pointers are refused by the builder). The basis code is the',
    'structured rationale; omit the "rationale" field for this outcome or',
    'use exactly the canonical product string for that basis ("No tier 0',
    'capability layer applies to the source.", "No tier 1 component layer',
    'applies to the source.", "No tier 2 connection layer applies to the',
    'source.", "No tier 3 data point layer applies to the source."). "n/a",',
    'vague phrases, placeholder evidence, extraction failure paraphrases and',
    'arbitrary free text are refused, and an extraction failure is never',
    'recorded as genuinely-not-applicable. Every evidence pointer in every',
    'conformance entry is grounded against slice files or node index with',
    'repository identity and line bounds. The owner approves each',
    'genuinely-not-applicable tier later on the proof record, so include no',
    'approver here.',
    'extraction-unavailable records honestly that the tier could not be',
    'extracted on a side; it is a product limitation, never a match and never',
    'an approved exception, and it blocks claims of complete capability',
    'conformance and Done until resolved.',
    'mismatched means conformance contradicts the source and blocks Done.',
    'missing means expected functionality is absent and blocks Done.',
    'Pointers that name graph nodes have the exact format',
    '<repository>:<Kind>/<local>: source pointers use the source token, for',
    `example ${sourceToken}:File/<path in this bundle>, ${sourceToken}:Symbol/<symbol name> and ${sourceToken}:Module/<module name>, copied from the nodeIndex section,`,
    `and target pointers use the target token, for example ${targetToken}:File/<path in this bundle> and ${targetToken}:Symbol/<symbol name>, copied from the targetNodeIndex section.`,
    'Copy node ids verbatim from those index sections, never invent one, and',
    'never use a bare file path as a node id.',
    'When the targetNodeIndex section names both a source twin and a compiled',
    'twin with the same path stem (for example a .ts file beside its compiled',
    '.js output), prefer the source twin and cite it: name the .ts, .tsx, .mts',
    'or .cts node, never the compiled .js, .jsx, .mjs or .cjs twin, unless no',
    'source twin is named in the index.',
    'A tier whose layer was not extracted on either side (no nodes of that',
    'tier on the source side or on the target side, for example Tier 0 and',
    'Tier 1 on a library repository with no screens) is unavailable, not matched and not missing:',
    'record it extraction-unavailable with the rationale',
    '"tier not present in source/target extraction". Never fabricate a',
    'matched, mismatched, missing or excepted entry for an absent tier.',
    'When the targetNodeIndex section is empty, no entry may claim',
    'matched, mismatched or excepted, because no real target pointer exists',
    'to copy: record every tier extraction-unavailable with the rationale',
    `"${TARGET_EVIDENCE_UNAVAILABLE_REASON}", and say in your overall rationale`,
    `that the bundle carries no target nodes for this item (${TARGET_EVIDENCE_UNAVAILABLE_REASON}).`,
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
 * The recorded rationale for a tier absent from an extraction (ticket #148,
 * decision D35): a tier with no nodes on a side was never extracted there, so
 * it is recorded `extraction-unavailable` with this reason, never claimed
 * matched, mismatched, missing or excepted. D35 gives extraction failure its
 * own outcome: it is a product limitation that blocks complete capability
 * conformance and Done until resolved, never an approved architectural match
 * and never an owner-approved exception. It cannot pass with no human
 * decision: the status engine blocks every `extraction-unavailable` entry
 * (proofBlockers), and board derive rule 2 lands the item in blocked.
 * Agent-authored claims naming an unavailable tier are normalized to
 * `extraction-unavailable` in the builder loop below instead of being coerced
 * to an approved match or exception.
 */
export const UNAVAILABLE_TIER_REASON = EXTRACTION_GAP_REASON

/**
 * The rationale one extraction-unavailable entry carries (ticket #211): the
 * recorded extraction reason (empty-target evidence when that is the cause,
 * otherwise the extraction-gap reason) always wins over unrelated agent
 * rationale. Only a specific, more precise extraction reason already recorded
 * on the entry is kept instead of the recorded default.
 */
function extractionUnavailableRationale(
  entryRationale: string | undefined,
  recordedReason: string,
): string {
  if (entryRationale !== undefined && isSpecificExtractionReason(entryRationale)) {
    return entryRationale.trim()
  }
  return recordedReason
}

/** One entry normalized to extraction-unavailable with the honest recorded reason. */
function toExtractionUnavailable(
  entry: MappingConformanceEntry,
  recordedReason: string,
): MappingConformanceEntry {
  const next: MappingConformanceEntry = {
    ...entry,
    outcome: 'extraction-unavailable',
    rationale: extractionUnavailableRationale(entry.rationale, recordedReason),
    evidence: [...entry.evidence],
  }
  delete next.inapplicability
  return next
}

function normalizeSlicePath(path: string): string {
  return normalizeEvidencePath(path)
}

function lineCountOfText(text: string): number {
  if (text === '') return 0
  const parts = text.split('\n')
  return parts.length - (parts[parts.length - 1] === '' ? 1 : 0)
}

function sliceRepoToken(value: string | undefined): string | undefined {
  return value !== undefined && isRepositoryToken(value) && value !== 'item' ? value : undefined
}

function lineCountsFor(
  files: readonly { path: string; text: string }[],
  provided: Readonly<Record<string, number>> | undefined,
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const file of files) {
    const path = normalizeSlicePath(file.path)
    const known = provided?.[file.path] ?? provided?.[path]
    if (known !== undefined) {
      counts.set(path, Math.max(counts.get(path) ?? 0, known))
    } else {
      counts.set(path, lineCountOfText(file.text))
    }
  }
  return counts
}

interface SliceGrounding {
  sourceRepos: Set<string>
  targetRepos: Set<string>
  all: EvidenceAvailabilityContext
  source: EvidenceAvailabilityContext
  target: EvidenceAvailabilityContext
}

/**
 * Build the repository, node and real line-count context for a mapping
 * slice. Hand-built slices fall back to their declared key and node indexes;
 * the mapping planner supplies explicit repositories and full-file counts.
 */
function sliceGrounding(slice: PlannedSlice): SliceGrounding {
  const keyRepo = sliceRepoToken(slice.key.split(':')[1])
  const sourceRepos = new Set<string>()
  const targetRepos = new Set<string>()
  const declaredSource = sliceRepoToken(slice.sourceRepository) ?? keyRepo
  if (declaredSource !== undefined) sourceRepos.add(declaredSource)
  const declaredTarget = sliceRepoToken(slice.targetRepository)
  if (declaredTarget !== undefined) targetRepos.add(declaredTarget)
  const nodeIds = new Set<string>([
    ...slice.nodeIds,
    ...(slice.nodeIndex?.ids ?? []),
    ...(slice.targetNodeIndex?.ids ?? []),
  ])
  for (const id of slice.nodeIds) {
    const parsed = parseNodeId(id)
    if (parsed === null || parsed.repo === 'item' || parsed.repo === 'shared') continue
    if (parsed.repo === declaredSource) sourceRepos.add(parsed.repo)
    else targetRepos.add(parsed.repo)
  }
  for (const id of slice.nodeIndex?.ids ?? []) {
    const parsed = parseNodeId(id)
    if (parsed !== null && parsed.repo !== 'item' && parsed.repo !== 'shared') {
      sourceRepos.add(parsed.repo)
    }
  }
  for (const id of slice.targetNodeIndex?.ids ?? []) {
    const parsed = parseNodeId(id)
    if (parsed !== null && parsed.repo !== 'item' && parsed.repo !== 'shared') {
      targetRepos.add(parsed.repo)
    }
  }
  if (sourceRepos.size === 0) {
    for (const id of slice.nodeIds) {
      const parsed = parseNodeId(id)
      if (parsed !== null && parsed.repo !== 'item' && parsed.repo !== 'shared') {
        sourceRepos.add(parsed.repo)
        break
      }
    }
  }
  const sourceCounts = lineCountsFor(slice.files, slice.sourceFileLineCounts)
  const targetCounts = lineCountsFor(slice.targetFiles ?? [], slice.targetFileLineCounts)
  const files: EvidenceFileFact[] = []
  for (const [path, lineCount] of sourceCounts) {
    for (const repository of sourceRepos) files.push({ repository, path, lineCount })
  }
  for (const [path, lineCount] of targetCounts) {
    for (const repository of targetRepos) files.push({ repository, path, lineCount })
  }
  const repos = new Set<string>([...sourceRepos, ...targetRepos])
  for (const id of nodeIds) {
    const parsed = parseNodeId(id)
    if (parsed !== null && parsed.repo !== 'item') repos.add(parsed.repo)
  }
  const all: EvidenceAvailabilityContext = { repos, nodeIds, files }
  const source: EvidenceAvailabilityContext = {
    repos: new Set([...sourceRepos]),
    nodeIds,
    files: files.filter((file) => sourceRepos.has(file.repository)),
  }
  const target: EvidenceAvailabilityContext = {
    repos: new Set([...targetRepos]),
    nodeIds,
    files: files.filter((file) => targetRepos.has(file.repository)),
  }
  return { sourceRepos, targetRepos, all, source, target }
}

function groundSlicePointer(
  pointer: string,
  grounding: SliceGrounding,
  side?: 'source' | 'target',
): MappingEvidenceRecord | null {
  const context =
    side === 'target' ? grounding.target : side === 'source' ? grounding.source : grounding.all
  const matched = matchEvidencePointer(pointer, context)
  if (matched === null) return null
  const resolvedSide =
    side ??
    (grounding.sourceRepos.has(matched.repository)
      ? 'source'
      : grounding.targetRepos.has(matched.repository)
        ? 'target'
        : undefined)
  return makeMappingEvidenceRecord({
    pointer,
    repository: matched.repository,
    kind: matched.kind,
    ...(matched.path === undefined ? {} : { path: matched.path }),
    ...(matched.startLine === undefined ? {} : { startLine: matched.startLine }),
    ...(matched.endLine === undefined ? {} : { endLine: matched.endLine }),
    ...(matched.lineCount === undefined ? {} : { lineCount: matched.lineCount }),
    ...(resolvedSide === undefined ? {} : { side: resolvedSide }),
  })
}

/** One entry the builder coerced or dropped for an unavailable tier. */
export interface UnavailableTierNote {
  tier: MappingConformanceEntry['tier']
  fromOutcome: MappingConformanceEntry['outcome']
  /** `extraction-unavailable` when downgraded in place, `dropped` when pointer validation dropped it. */
  toOutcome: 'extraction-unavailable' | 'dropped'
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
  /** Entries coerced to extraction-unavailable or dropped for an unavailable tier. */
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
 * a later run does not propose them again. Claims naming a tier the slice
 * reports as not extracted on a side (ticket #148) or a target side with no
 * nodes for the item (ticket #177) are normalised in place to
 * extraction-unavailable with a rationale, never coerced to an approved
 * match or exception (decision D35). The proposal carries no parity and no
 * confidence: accepting it records conformance only (ticket #18).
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
  const grounding = sliceGrounding(input.slice)
  const groundedRecords = new Map<string, MappingEvidenceRecord>()
  const ungroundedEvidence: string[] = []
  for (const entry of input.answer.conformance) {
    for (const pointer of entry.evidence) {
      const record = groundSlicePointer(pointer, grounding)
      if (record === null) {
        ungroundedEvidence.push(
          `Conformance evidence for ${entry.tier} is not grounded in this slice: ${pointer}`,
        )
      } else {
        groundedRecords.set(pointer, record)
      }
    }
    for (const pointer of entry.inapplicability?.evidence ?? []) {
      const record = groundSlicePointer(pointer, grounding)
      if (record === null) {
        ungroundedEvidence.push(
          `Inapplicability evidence for ${entry.tier} is not in this slice: ${pointer}`,
        )
      } else {
        groundedRecords.set(pointer, record)
      }
    }
  }
  if (ungroundedEvidence.length > 0) {
    const present = presentAnswerTiers(input.answer)
    return {
      proposal: null,
      excluded: 0,
      unavailableTiers: [],
      fabricatedTargetPointers: [],
      fabricatedSourcePointers: [],
      droppedPointers: [],
      answerRefusal: {
        missingTiers: PROOF_TIERS.filter((tier) => !present.has(tier)),
        issues: ungroundedEvidence,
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
  // including entries in every outcome on unavailable tiers. Pointers that
  // are not node ids, and indexes the cap truncated (omitted > 0), are not
  // judged here: absence from a partial index proves nothing.
  const targetIndex = input.slice.targetNodeIndex
  const sourceIndex = input.slice.nodeIndex
  // An empty target side (ticket #177): the slice names the absence
  // itself, or its complete target index is empty. Claims recorded against
  // it prove nothing about the tier (no target node was ever offered to
  // copy), so they are recorded extraction-unavailable below with this
  // named reason instead of being kept as matched, missing or excepted.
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
    // Extraction gaps (decision D35, extending #148 and #177): a tier not
    // extracted on a side, or a slice whose target side carries no nodes
    // for the item, cannot support a matched, mismatched, missing or
    // excepted claim. A claim reusing the legacy Migration 1/2 extraction
    // reason as an excepted exception is also an extraction gap, never an
    // approved architectural match. Those claims are normalized in place
    // to extraction-unavailable with the recorded extraction reason (ticket
    // #211: empty-target evidence when present, otherwise the recorded
    // extraction-gap reason), never replaced by unrelated agent rationale,
    // never coerced to an approved match or exception and never silently
    // kept. extraction-unavailable needs no target pointer, so no pointer is
    // fabricated and the four-tier completeness (#189) is preserved. An
    // entry already recorded extraction-unavailable also gets the recorded
    // reason when its rationale is missing or unrelated; a genuinely-not-
    // applicable entry with its required structured support stays distinct
    // and is kept as written.
    const recordedExtractionReason = targetEvidenceUnavailable ?? UNAVAILABLE_TIER_REASON
    if (entry.outcome === 'extraction-unavailable') {
      conformance.push(toExtractionUnavailable(entry, recordedExtractionReason))
      continue
    }
    const legacyExtractionGap =
      entry.outcome === 'excepted' &&
      (input.answer.exceptions ?? []).some(
        (exception) => exception.tier === entry.tier && isLegacyExtractionGapException(exception),
      )
    if (
      entry.outcome !== 'genuinely-not-applicable' &&
      (tierUnavailable(entry.tier) ||
        targetEvidenceUnavailable !== undefined ||
        legacyExtractionGap)
    ) {
      unavailableTiers.push({
        tier: entry.tier,
        fromOutcome: entry.outcome,
        toOutcome: 'extraction-unavailable',
        ...(recordedExtractionReason === UNAVAILABLE_TIER_REASON
          ? {}
          : { reason: recordedExtractionReason }),
      })
      conformance.push(toExtractionUnavailable(entry, recordedExtractionReason))
      continue
    }
    conformance.push({ ...entry, evidence: [...entry.evidence] })
  }
  const keptTiers = new Set(conformance.map((entry) => entry.tier))
  const exceptedTiers = new Set(
    conformance.filter((entry) => entry.outcome === 'excepted').map((entry) => entry.tier),
  )
  // An exception rides only on an excepted entry: extraction gaps,
  // mismatches, missing functionality and genuine inapplicability never
  // carry an exception forward.
  const exceptions = (input.answer.exceptions ?? []).filter((exception) =>
    exceptedTiers.has(exception.tier),
  )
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
  const finalRecords = new Map<string, MappingEvidenceRecord>()
  const sourceEvidence: string[] = []
  const targetEvidence: string[] = []
  const addGrounded = (pointer: string, record: MappingEvidenceRecord | null): void => {
    if (record === null) return
    finalRecords.set(pointer, record)
    if (record.side === 'target') targetEvidence.push(pointer)
    else sourceEvidence.push(pointer)
  }
  for (const [path] of lineCountsFor(input.slice.files, input.slice.sourceFileLineCounts)) {
    addGrounded(path, groundSlicePointer(path, grounding, 'source'))
  }
  for (const [path] of lineCountsFor(
    input.slice.targetFiles ?? [],
    input.slice.targetFileLineCounts,
  )) {
    addGrounded(path, groundSlicePointer(path, grounding, 'target'))
  }
  for (const id of input.slice.nodeIds) {
    addGrounded(id, groundSlicePointer(id, grounding))
  }
  for (const entry of conformance) {
    addGrounded(entry.sourcePointer, groundSlicePointer(entry.sourcePointer, grounding, 'source'))
    if (entry.targetPointer !== undefined) {
      addGrounded(entry.targetPointer, groundSlicePointer(entry.targetPointer, grounding, 'target'))
    }
    for (const pointer of entry.evidence) {
      const record = groundedRecords.get(pointer) ?? groundSlicePointer(pointer, grounding)
      addGrounded(pointer, record ?? null)
    }
    for (const pointer of entry.inapplicability?.evidence ?? []) {
      const record = groundedRecords.get(pointer) ?? groundSlicePointer(pointer, grounding)
      addGrounded(pointer, record ?? null)
    }
  }
  // The strict content schema re-validates the complete result (issue #189):
  // explicit drops that removed a tier were refused above, never padded.
  const content = mappingCompleteContentSchema.parse({
    itemId,
    conformance,
    ...(exceptions.length > 0 ? { exceptions } : {}),
    ...(trackedBy.length > 0 ? { trackedBy } : {}),
    ...(flows.length > 0 ? { flows } : {}),
    ...(input.answer.rationale === undefined ? {} : { rationale: input.answer.rationale }),
    ...(finalRecords.size > 0 ? { evidenceGrounding: [...finalRecords.values()] } : {}),
  } satisfies MappingContent)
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
