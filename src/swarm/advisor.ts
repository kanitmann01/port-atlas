import { z } from 'zod'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import type { AdvisorProposal } from '../shared/proposal.ts'
import { advisorProposalNoteSchema } from '../shared/proposal.ts'
import { MAX_QUOTE_CHARS } from './ontology.ts'
import type { PlannedSlice, SliceFile, SliceReport } from './planning.ts'
import { sliceKey } from './rules.ts'

/** Which advisor pass this is: pre-port source risks, or post-port gaps. */
export type AdvisorMode = 'pre-port' | 'post-port'

/** The item and module an advisor pass is scoped to: the job sheet's module. */
export interface AdvisorScope {
  itemId: string
  module: string
  /** Pass kind; absent means the original pre-port source risk pass. */
  mode?: AdvisorMode | undefined
  /** Approved criteria text for a post-port pass (never source code). */
  criteria?: readonly string[] | undefined
}

const advisorAnswerNoteSchema = z.strictObject({
  id: z.string().min(1).optional(),
  text: z.string().min(1),
  evidence: z.array(z.string().min(1)).optional(),
})

/**
 * What one advisor slice must answer: risk notes only. A note may carry an
 * id; the proposal builder fills one in for notes that arrive without, so
 * every note on the item can be named in a disposition.
 */
export const advisorAnswerSchema = z
  .strictObject({
    notes: z.array(advisorAnswerNoteSchema),
  })
  .superRefine((answer, ctx) => {
    const seen = new Set<string>()
    answer.notes.forEach((note, index) => {
      if (note.id === undefined) return
      if (seen.has(note.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate advisor note id ${note.id}`,
          path: ['notes', index, 'id'],
        })
      }
      seen.add(note.id)
    })
  })
export type AdvisorAnswer = z.infer<typeof advisorAnswerSchema>

/** The instruction one advisor slice receives. */
export function advisorInstruction(scope: AdvisorScope): string {
  if (scope.mode === 'post-port') {
    return [
      `You are the post-port advisor for Port Atlas item ${scope.itemId}.`,
      `Read only the NEW target code named in this job: ${scope.module}.`,
      'The bundle contains only that target code and the approved criteria text, and they are the only things you may judge.',
      `Approved criteria: ${(scope.criteria ?? []).join(' | ')}`,
      'Compare the new target code against the approved criteria only. Never read old or source code beyond the criteria text already approved and carried in this bundle.',
      'Edit nothing: change no files, propose no code, and write no criteria.',
      'Leave gap notes only, for the owner to act on:',
      'places where the new code does not yet meet a named criterion. Cite the target files in the bundle as evidence.',
      'Answer with one JSON object that matches the output schema, and nothing else:',
      'no prose, no code fences.',
    ].join(' ')
  }
  return [
    `You are the advisor for Port Atlas item ${scope.itemId}.`,
    `Read only the module named in this job: ${scope.module}.`,
    'The bundle contains only that module, and it is the only thing you may read.',
    'Edit nothing: change no files, propose no code, and write no criteria.',
    'Leave risk notes only, for the owner to turn into named checks or waive:',
    'places where testing must keep an eye on neighbouring behaviour, tangled or',
    'duplicated code that needs a recorded choice, and side effects on connected',
    'pieces that need regression checks. Cite the files in the bundle as evidence.',
    'Answer with one JSON object that matches the output schema, and nothing else:',
    'no prose, no code fences.',
  ].join(' ')
}

/** The JSON schema of the expected advisor answer, sent inside its bundle. */
export function advisorAnswerJsonSchema(): unknown {
  return z.toJSONSchema(advisorAnswerSchema)
}

export interface AdvisorTaskDefinition {
  instruction: string
  outputSchema: unknown
  vocabulary: { kinds: string[]; relations: string[] }
}

/**
 * Everything that defines the advisor task apart from the slice: the
 * instruction naming the one module, the answer schema, and no floor
 * vocabulary (the advisor proposes notes, not ontology terms).
 */
export function advisorTaskDefinition(scope: AdvisorScope): AdvisorTaskDefinition {
  return {
    instruction: advisorInstruction(scope),
    outputSchema: advisorAnswerJsonSchema(),
    vocabulary: { kinds: [], relations: [] },
  }
}

export interface PlanAdvisorSliceInput {
  /** The source repository name as the workspace config tags it. */
  sourceRepository: string
  /** The target repository name, for a post-port pass. */
  targetRepository?: string | undefined
  /** Pass kind; absent means the original pre-port source risk pass. */
  mode?: AdvisorMode | undefined
  /** Approved criteria text a post-port pass must carry. */
  criteria?: readonly string[] | undefined
  /** The one module of the job sheet the advisor may read. */
  module: string
  /** The graph nodes of that module only. */
  nodeIds: string[]
  /** Excerpts of that module only, already scoped by the caller. */
  files: SliceFile[]
}

function sliceReport(files: readonly SliceFile[]): SliceReport {
  const paths = new Set(files.map((file) => file.path))
  return {
    filesIncluded: paths.size,
    filesCut: 0,
    charsIncluded: files.reduce((sum, file) => sum + file.text.length, 0),
    charsCut: 0,
    charsWindowCut: 0,
    missingPaths: [],
    pastEndCitations: [],
    truncated: false,
  }
}

/**
 * Plan the one advisor slice: exactly the module named in the job, with the
 * files the caller scoped to it. An empty module or file list is refused, so
 * an advisor run can never quietly broaden (or empty) its reading.
 */
export function planAdvisorSlice(input: PlanAdvisorSliceInput): PlannedSlice {
  if (input.module.trim() === '') {
    throw new AtlasError({
      code: ATLAS_CODES.taskUnsupported,
      message: 'An advisor pass needs the module named in the job',
      why: 'no module name was given, so there is nothing to scope the reading to',
      fix: 'Name the one module from the job sheet, then plan the advisor slice again',
      preserved: 'nothing was changed: no slice was planned',
    })
  }
  if (input.files.length === 0) {
    throw new AtlasError({
      code: ATLAS_CODES.taskUnsupported,
      message: 'An advisor pass needs the files of the named module (at least one file)',
      why: `module ${input.module} carries no files, so the advisor would read nothing`,
      fix: 'Scope the module files from the tier maps, then plan the advisor slice again',
      preserved: 'nothing was changed: no slice was planned',
    })
  }
  if (input.mode === 'post-port') {
    if ((input.criteria ?? []).length === 0) {
      throw new AtlasError({
        code: ATLAS_CODES.taskUnsupported,
        message: 'A post-port advisor pass needs the approved criteria',
        why: `module ${input.module} has no criteria text, so the new code cannot be compared against criteria only`,
        fix: 'Carry the item approved criteria text into the pass, then plan the advisor slice again',
        preserved: 'nothing was changed: no slice was planned',
      })
    }
    if ((input.targetRepository ?? '').trim() === '') {
      throw new AtlasError({
        code: ATLAS_CODES.taskUnsupported,
        message: 'A post-port advisor pass needs the target repository',
        why: `module ${input.module} names no target repository, so target files cannot be scoped to the new code`,
        fix: 'Name the target repository from the workspace config, then plan the advisor slice again',
        preserved: 'nothing was changed: no slice was planned',
      })
    }
  }
  const repo =
    input.mode === 'post-port' ? (input.targetRepository as string) : input.sourceRepository
  return {
    key: sliceKey({
      task: 'advisor',
      repo,
      kind: 'Module',
      name: input.module,
    }),
    title: input.module,
    nodeIds: [...input.nodeIds].sort(),
    files: input.files,
    report: sliceReport(input.files),
    aliases: [],
  }
}

export interface BuildAdvisorProposalInput {
  id: string
  runId: string
  slice: PlannedSlice
  answer: AdvisorAnswer
  scope: AdvisorScope
  createdAt: string
}

/**
 * Assemble the pending advisor proposal for one validated answer. Notes
 * without an id are numbered in answer order (`advisor-1`, `advisor-2`, ...)
 * so the owner can name each one in a conversion or waiver. The proposal is
 * pending: accepting it in Review is not a disposition, the criteria gate
 * rules on attached notes.
 */
export function buildAdvisorProposal(input: BuildAdvisorProposalInput): AdvisorProposal {
  const notes = input.answer.notes.map((note, index) => ({
    id: note.id ?? `advisor-${index + 1}`,
    text: note.text,
    ...(note.evidence === undefined ? {} : { evidence: [...note.evidence] }),
  }))
  const parsed = z.array(advisorProposalNoteSchema).parse(notes)
  return {
    schemaVersion: 1,
    id: input.id,
    kind: 'advisor',
    runId: input.runId,
    item: input.scope.itemId,
    title:
      input.scope.mode === 'post-port'
        ? `Advisor gaps for ${input.scope.module}`
        : `Advisor notes for ${input.scope.module}`,
    slice: input.slice.key,
    ...(input.scope.mode === undefined ? {} : { mode: input.scope.mode }),
    module: input.scope.module,
    notes: parsed,
    rationale: '',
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
