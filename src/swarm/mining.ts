import { z } from 'zod'
import type { Json } from '../shared/json.ts'
import {
  type GenericProposal,
  type MinedEntry,
  minedContentSchema,
  minedEntrySchema,
  minedEntrySignature,
} from '../shared/proposal.ts'
import { MAX_QUOTE_CHARS, type OntologyPair } from './ontology.ts'
import type { PlannedSlice } from './planning.ts'

export { type MinedEntry, minedEntrySchema, minedEntrySignature }

/**
 * What one mining slice must answer: Tier 0 to Tier 3 entries, each with an
 * evidence pointer and a confidence. Confidence is triage colour only: it
 * confers no acceptance and no Done, and the owner decides in Review.
 */
export const miningAnswerSchema = z
  .strictObject({
    entries: z.array(minedEntrySchema).min(1),
    rationale: z.string().optional(),
  })
  .superRefine((answer, ctx) => {
    const seen = new Set<string>()
    answer.entries.forEach((entry, index) => {
      const signature = minedEntrySignature(entry)
      if (seen.has(signature)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate mined entry for ${entry.title}`,
          path: ['entries', index],
        })
      }
      seen.add(signature)
    })
  })
export type MiningAnswer = z.infer<typeof miningAnswerSchema>

/** The JSON schema of the expected mining answer, sent inside its bundle. */
export function miningAnswerJsonSchema(): unknown {
  return z.toJSONSchema(miningAnswerSchema)
}

/** The instruction one mining slice receives, naming the configured pair. */
export function miningInstruction(pair: OntologyPair = {}): string {
  const source = pair.sourceName ?? 'the source repository'
  const target = pair.targetName ?? 'the target repository'
  const sourceToken = pair.sourceName ?? '<repository>'
  return [
    'You are mining features for Port Atlas, a tool that tracks the port of',
    `${source} to ${target}.`,
    'Read only the slice of the pinned source repository in this bundle. Edit',
    'nothing, run no code, and propose no porting work.',
    'Extract the entries this slice shows, by tier: Tier 0 capabilities (what',
    'the system does, by business area), Tier 1 components (front-end to',
    'back-end to database wiring), Tier 2 code connections (classes,',
    'functions, modules and who calls or depends on whom), and Tier 3 data',
    'points (where a value inside a function comes from, how it changes, and',
    'where it goes). Give every entry a title, its area, the source node ids',
    'it traces to, and at least one evidence pointer as a file and line or a',
    'document section from this slice. Give every entry a confidence from 0',
    'to 1: confidence is triage colour only and confers no acceptance.',
    'Source node ids have the exact format <repository>:<Kind>/<local>, for',
    `example ${sourceToken}:File/<path in this bundle>, ${sourceToken}:Symbol/<symbol name> and ${sourceToken}:Module/<module name>.`,
    'Copy every sourceNodeId verbatim from the nodeIndex section of this',
    'bundle: those are the real graph node ids for the files in this slice.',
    'Never invent a node id, and never use a bare file path as a node id.',
    'Answer with one JSON object that matches the output schema, and nothing',
    'else: no prose, no code fences.',
  ].join(' ')
}

/** The instruction with no pair named: the generic wording. */
export const MINING_INSTRUCTION = miningInstruction()

export interface MiningTaskDefinition {
  instruction: string
  outputSchema: unknown
  vocabulary: { kinds: string[]; relations: string[] }
}

/**
 * Everything that defines the mining task apart from the slice: the
 * instruction and the answer schema, and no floor vocabulary (mining
 * proposes entries, not ontology terms).
 */
export function miningTaskDefinition(pair: OntologyPair = {}): MiningTaskDefinition {
  return {
    instruction: miningInstruction(pair),
    outputSchema: miningAnswerJsonSchema(),
    vocabulary: { kinds: [], relations: [] },
  }
}

export interface BuildMiningProposalInput {
  id: string
  runId: string
  slice: PlannedSlice
  answer: MiningAnswer
  createdAt: string
  /** Signatures of entries a rejected proposal already carries: never re-proposed. */
  excludedSignatures?: ReadonlySet<string> | undefined
}

export interface BuiltMiningProposal {
  /** Null when every entry was already rejected: nothing is left to review. */
  proposal: GenericProposal | null
  /** How many entries the rejection memory dropped from this answer. */
  excluded: number
}

/**
 * Assemble the pending feature proposal for one validated mining answer.
 * Entries a rejected proposal already carries (by signature) are dropped, so
 * a later run does not propose them again; a duplicate inside one answer
 * keeps its first spelling. The proposal is a `feature` kind in the shared
 * review queue, decided per proposal like every other kind.
 */
export function buildMiningProposal(input: BuildMiningProposalInput): BuiltMiningProposal {
  const excludedSet = input.excludedSignatures ?? new Set<string>()
  const seen = new Set<string>()
  const entries: MinedEntry[] = []
  let excluded = 0
  for (const entry of input.answer.entries) {
    const signature = minedEntrySignature(entry)
    if (excludedSet.has(signature) || seen.has(signature)) {
      excluded += 1
      continue
    }
    seen.add(signature)
    entries.push({
      tier: entry.tier,
      title: entry.title,
      area: entry.area,
      sourceNodeIds: [...entry.sourceNodeIds],
      evidence: [...entry.evidence],
      confidence: entry.confidence,
      ...(entry.rationale === undefined ? {} : { rationale: entry.rationale }),
    })
  }
  if (entries.length === 0) return { proposal: null, excluded }
  const content = minedContentSchema.parse({
    entries,
    ...(input.answer.rationale === undefined ? {} : { rationale: input.answer.rationale }),
  })
  const evidence = [
    input.slice.key,
    ...input.slice.nodeIds,
    ...input.slice.files.map((file) => file.path),
    ...entries.flatMap((entry) => entry.evidence),
  ]
  return {
    proposal: {
      schemaVersion: 1,
      id: input.id,
      kind: 'feature',
      runId: input.runId,
      title: `Mined features for ${input.slice.title}`,
      sourceEvidence: [...new Set(evidence)],
      targetEvidence: [],
      rationale: input.answer.rationale ?? '',
      content: content as unknown as Json,
      quotedExcerpts: input.slice.files.map((file) => file.text.slice(0, MAX_QUOTE_CHARS)),
      decision: 'pending',
      createdAt: input.createdAt,
    },
    excluded,
  }
}
