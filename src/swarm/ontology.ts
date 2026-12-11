import { z } from 'zod'
import { KNOWN_NODE_KINDS, KNOWN_RELATIONS } from '../shared/vocab.ts'
import type { PlannedSlice } from './planning.ts'

/** A type the swarm proposes for the ontology: a kind with its definition. */
export const ontologyTermSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'Type names are identifiers such as Screen or IpcChannel'),
  definition: z.string().min(1),
  /** Where in the slice the proposal saw it (relative paths or node ids). */
  evidence: z.array(z.string().min(1)).optional(),
})

/** A relation the swarm proposes: a snake_case name with its definition and ends. */
export const ontologyRelationSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9_]*$/, 'Relation names are snake_case such as renders or ports_to'),
  definition: z.string().min(1),
  from: z.array(z.string().min(1)).optional(),
  to: z.array(z.string().min(1)).optional(),
  evidence: z.array(z.string().min(1)).optional(),
})
export type OntologyTerm = z.infer<typeof ontologyTermSchema>
export type OntologyRelation = z.infer<typeof ontologyRelationSchema>

/** What one ontology slice must answer: one JSON object, nothing else. */
export const ontologyAnswerSchema = z
  .strictObject({
    types: z.array(ontologyTermSchema),
    relations: z.array(ontologyRelationSchema),
    rationale: z.string().optional(),
  })
  .superRefine((answer, ctx) => {
    if (answer.types.length === 0 && answer.relations.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'An answer proposes at least one type or relation',
        path: [],
      })
    }
    // A relation end must be a type this answer defines or a floor kind.
    const known = new Set(
      [...KNOWN_NODE_KINDS, ...answer.types.map((term) => term.name)].map((name) =>
        name.toLowerCase(),
      ),
    )
    answer.relations.forEach((relation, index) => {
      for (const field of ['from', 'to'] as const) {
        for (const end of relation[field] ?? []) {
          if (!known.has(end.toLowerCase())) {
            ctx.addIssue({
              code: 'custom',
              message: `Names ${end}, which is not a type of this answer or the floor vocabulary`,
              path: ['relations', index, field],
            })
          }
        }
      }
    })
  })
export type OntologyAnswer = z.infer<typeof ontologyAnswerSchema>

/** One name dropped by the merge, and the first spelling that was kept. */
export const mergeNoteSchema = z.strictObject({
  kind: z.enum(['type', 'relation']),
  kept: z.string().min(1),
  dropped: z.string().min(1),
})
export type MergeNote = z.infer<typeof mergeNoteSchema>

export interface MergedOntology {
  types: OntologyTerm[]
  relations: OntologyRelation[]
  mergeNotes: MergeNote[]
}

/**
 * Merge slice answers into one ontology: type and relation names are
 * deduplicated case-insensitively, the first spelling wins, and every dropped
 * name is recorded so the proposal can say what the merge did.
 */
export function mergeOntologyAnswers(answers: readonly OntologyAnswer[]): MergedOntology {
  const types = new Map<string, OntologyTerm>()
  const relations = new Map<string, OntologyRelation>()
  const mergeNotes: MergeNote[] = []
  for (const answer of answers) {
    for (const term of answer.types) {
      const key = term.name.toLowerCase()
      const kept = types.get(key)
      if (kept === undefined) types.set(key, term)
      else mergeNotes.push({ kind: 'type', kept: kept.name, dropped: term.name })
    }
    for (const relation of answer.relations) {
      const key = relation.name.toLowerCase()
      const kept = relations.get(key)
      if (kept === undefined) relations.set(key, relation)
      else mergeNotes.push({ kind: 'relation', kept: kept.name, dropped: relation.name })
    }
  }
  return { types: [...types.values()], relations: [...relations.values()], mergeNotes }
}

/**
 * The proposal record written to the cache for one validated answer. It is the
 * spec's Proposal with kind `ontology` and the proposed terms, always pending
 * until the owner decides in Review.
 */
export const ontologyProposalSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^P-\d{3}$/),
  kind: z.literal('ontology'),
  runId: z.string().min(1),
  /** The slice key this answer came from. */
  slice: z.string().min(1),
  types: z.array(ontologyTermSchema),
  relations: z.array(ontologyRelationSchema),
  rationale: z.string(),
  /** What the merge dropped, when names collided case-insensitively. */
  merged: z.array(mergeNoteSchema),
  /** Slice key, node ids and export-relative paths: never a repository path. */
  sourceEvidence: z.array(z.string().min(1)),
  quotedExcerpts: z.array(z.string()),
  decision: z.literal('pending'),
  createdAt: z.iso.datetime({ offset: true }),
})
export type OntologyProposal = z.infer<typeof ontologyProposalSchema>

/** At most this many characters of one file are quoted in a proposal. */
export const MAX_QUOTE_CHARS = 500

export interface BuildProposalInput {
  id: string
  runId: string
  slice: PlannedSlice
  answer: OntologyAnswer
  createdAt: string
}

/** Assemble the pending proposal for one validated slice answer. */
export function buildOntologyProposal(input: BuildProposalInput): OntologyProposal {
  const merged = mergeOntologyAnswers([input.answer])
  return {
    schemaVersion: 1,
    id: input.id,
    kind: 'ontology',
    runId: input.runId,
    slice: input.slice.key,
    types: merged.types,
    relations: merged.relations,
    rationale: input.answer.rationale ?? '',
    merged: merged.mergeNotes,
    sourceEvidence: [
      input.slice.key,
      ...input.slice.nodeIds,
      ...input.slice.files.map((file) => file.path),
    ],
    quotedExcerpts: input.slice.files.map((file) => file.text.slice(0, MAX_QUOTE_CHARS)),
    decision: 'pending',
    createdAt: input.createdAt,
  }
}

/** The JSON schema of the expected answer, sent to the swarm inside its bundle. */
export function ontologyAnswerJsonSchema(): unknown {
  return z.toJSONSchema(ontologyAnswerSchema)
}

/** The instruction one ontology slice receives. */
export const ONTOLOGY_INSTRUCTION = [
  'You are proposing the ontology of Port Atlas, a tool that tracks the port of',
  'agent-desk (a Python desktop app) to nexuus-bot (a TypeScript and Electron app).',
  'Read the slice of the source repository in this bundle. Propose the types and',
  'relations that the product itself uses, in its own vocabulary: type names are',
  'identifiers such as Screen or Panel, relation names are snake_case such as',
  'renders or navigates_to. The vocabulary given in the bundle is a floor, not a',
  'closed list: reuse its names where they fit and propose new ones only when the',
  'slice needs them. Give every type and relation a one-sentence definition and',
  'cite the files or symbols that justify it as evidence.',
  'Answer with one JSON object that matches the output schema, and nothing else:',
  'no prose, no code fences.',
].join(' ')

export interface OntologyTaskDefinition {
  instruction: string
  outputSchema: unknown
  vocabulary: { kinds: string[]; relations: string[] }
}

/**
 * Everything that defines the task, apart from the slice itself: the
 * instruction, the answer schema and the floor vocabulary. The bundle sends it
 * and the slice digest covers it, so changing the task never reuses a result.
 */
export function ontologyTaskDefinition(): OntologyTaskDefinition {
  return {
    instruction: ONTOLOGY_INSTRUCTION,
    outputSchema: ontologyAnswerJsonSchema(),
    vocabulary: { kinds: [...KNOWN_NODE_KINDS], relations: [...KNOWN_RELATIONS] },
  }
}
