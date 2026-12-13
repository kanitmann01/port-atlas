import { z } from 'zod'
import type { Json } from '../shared/json.ts'
import {
  type GenericProposal,
  type MappingConformanceEntry,
  type MappingContent,
  type MappingFlow,
  type MappingTrackedBy,
  mappingConformanceSignature,
  mappingContentSchema,
  mappingFlowSignature,
  mappingTrackedBySignature,
} from '../shared/proposal.ts'
import { MAX_QUOTE_CHARS, type OntologyPair } from './ontology.ts'
import type { PlannedSlice } from './planning.ts'

export {
  type MappingConformanceEntry,
  mappingConformanceEntrySchema,
  mappingConformanceSignature,
  mappingContentSchema,
  mappingFlowSignature,
  mappingTrackedBySignature,
} from '../shared/proposal.ts'

/**
 * What one cross-mapping slice must answer (ticket #18): per-tier conformance
 * of exactly the new item against exactly its old item, the exceptions its
 * excepted tiers claim, tracked_by hints to existing issues, and usage flows
 * as step trees. Usage flows document source behaviour only: the schema
 * refuses flow evidence from target future-goals documents (decision D12),
 * and no entry carries a parity value or a confidence: confidence is never
 * conformance.
 */
export const mappingAnswerSchema = mappingContentSchema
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
    'per tier: matched, missing, or excepted, for exactly the new item against',
    'exactly its old item. Every entry names its source pointer (the old side)',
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

export interface BuiltMappingProposal {
  /** Null when every entry was already rejected: nothing is left to review. */
  proposal: GenericProposal | null
  /** How many entries the rejection memory dropped from this answer. */
  excluded: number
}

/**
 * Assemble the pending `ports_to` proposal for one validated mapping answer.
 * Entries a rejected proposal already carries (by signature) are dropped, so
 * a later run does not propose them again. The proposal carries no parity and
 * no confidence: accepting it records conformance only (ticket #18).
 */
export function buildMappingProposal(input: BuildMappingProposalInput): BuiltMappingProposal {
  const excludedSet = input.excludedSignatures ?? new Set<string>()
  const itemId = input.answer.itemId
  let excluded = 0
  const conformance: MappingConformanceEntry[] = []
  for (const entry of input.answer.conformance) {
    if (excludedSet.has(mappingConformanceSignature(itemId, entry))) {
      excluded += 1
      continue
    }
    conformance.push({ ...entry, evidence: [...entry.evidence] })
  }
  const keptTiers = new Set(conformance.map((entry) => entry.tier))
  const exceptions = (input.answer.exceptions ?? []).filter((exception) => {
    if (!keptTiers.has(exception.tier)) return false
    return true
  })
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
  if (conformance.length === 0) {
    return { proposal: null, excluded }
  }
  // An excepted tier whose entry was dropped by the rejection memory must not
  // leave a dangling exception behind; the content schema re-validates the rest.
  const exceptedKept = conformance.some((entry) => entry.outcome === 'excepted')
  const keptExceptions = exceptedKept ? exceptions : []
  const content = mappingContentSchema.parse({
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
      rationale: input.answer.rationale ?? '',
      content: content as unknown as Json,
      quotedExcerpts: input.slice.files.map((file) => file.text.slice(0, MAX_QUOTE_CHARS)),
      targetQuotedExcerpts: (input.slice.targetFiles ?? []).map((file) =>
        file.text.slice(0, MAX_QUOTE_CHARS),
      ),
      decision: 'pending',
      createdAt: input.createdAt,
    },
    excluded,
  }
}
