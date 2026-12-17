import { z } from 'zod'
import { gateRecordSchema } from '../../shared/contracts.ts'
import { graphNodeIdSchema, itemIdSchema, parseNodeId } from '../../shared/ids.ts'
import { isRepositoryToken, type RepositoryName } from '../../shared/repos.ts'

/**
 * The document families a documented flow is read from. One parser per kind;
 * a kind may span more than one document (the North Star statements and their
 * evidence record are two).
 */
export const FLOW_KINDS = [
  'mvp-walk',
  'north-star',
  'prd-surfaces',
  'prd-actions',
  'todos-chain',
  'e2e-titles',
  'ticket-spec',
] as const
export const flowKindSchema = z.enum(FLOW_KINDS)
export type FlowKind = z.infer<typeof flowKindSchema>

/**
 * A flow's provenance. Documented flows are `parsed` facts; a flow the swarm
 * proposes stays `proposed` until the owner accepts it, which makes it
 * `confirmed`. A flow is never an `override`: overrides replace a status, not
 * a record.
 */
export const flowProvenanceSchema = z.enum(['parsed', 'proposed', 'confirmed'])
export type FlowProvenance = z.infer<typeof flowProvenanceSchema>

/**
 * Where a flow or step was read: the repository whose export holds the
 * document, its path inside that export, and the inclusive line range.
 */
export const evidencePointerSchema = z
  .object({
    repository: z
      .string()
      .refine(
        (value) => isRepositoryToken(value) && value !== 'shared' && value !== 'item',
        'Flow repositories are configured names (one safe token)',
      ),
    path: z.string().min(1),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
  })
  .refine((value) => value.endLine >= value.startLine, {
    message: 'An evidence range ends at or after its start',
    path: ['endLine'],
  })
export type EvidencePointer = z.infer<typeof evidencePointerSchema>

/**
 * A name a step mentions. A `screen` or an `action` is a name the graph knows,
 * with `match` telling an exact-case spelling (the fact to link) from one that
 * differs only in case (a variant, material for a proposal). `unknown` is a
 * name written like a UI name that matches no screen or action, kept so the
 * step's wording is not silently dropped.
 */
export const mentionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.enum(['screen', 'action']),
    name: z.string().min(1),
    match: z.enum(['exact', 'case']),
  }),
  z.object({ kind: z.literal('unknown'), name: z.string().min(1) }),
])
export type Mention = z.infer<typeof mentionSchema>

/**
 * One step of a flow. `itemId` is the port item the step maps to; it stays
 * absent until cross-mapping assigns one, so a documented flow's steps are
 * complete without it.
 */
export const flowStepSchema = z.object({
  index: z.number().int().positive(),
  text: z.string().min(1),
  itemId: itemIdSchema.optional(),
  evidence: evidencePointerSchema,
  mentions: z.array(mentionSchema),
})
export type FlowStep = z.infer<typeof flowStepSchema>

/**
 * A Flow node id, `<repository>:Flow/<key>`, as the registry and the graph
 * both key a flow. The repository is one of the two port roles, never the
 * shared evidence source: a flow is a feature of a product, not a document.
 */
export const flowNodeIdSchema = graphNodeIdSchema.refine((id) => {
  const parsed = parseNodeId(id)
  if (parsed === null || parsed.repo === 'shared' || parsed.repo === 'item') return false
  const key = parsed.local.slice('Flow/'.length)
  return parsed.local.startsWith('Flow/') && key !== ''
}, 'Flow ids look like <repository>:Flow/mvp-walk')

/**
 * One durable flow record, as `registry/flows/` stores it and as the graph
 * materialises it into Flow and FlowStep nodes. `id` is the Flow node id
 * (`<repository>:Flow/<key>`), so the registry record and the graph node name
 * the same flow.
 */
export const documentedFlowSchema = z.object({
  schemaVersion: z.literal(1),
  id: flowNodeIdSchema,
  name: z.string().min(1),
  kind: flowKindSchema,
  sourceDocument: evidencePointerSchema,
  provenance: flowProvenanceSchema,
  steps: z.array(flowStepSchema).min(1),
  /** True when a validation identity confirmed this flow in simulation. */
  validationOnly: z.boolean().optional(),
  gateRecord: gateRecordSchema.optional(),
})
export type DocumentedFlow = z.infer<typeof documentedFlowSchema>

/**
 * Something a parser could not read. A parser reports it and keeps going. It
 * names the document it came from, so a build can attribute the warning.
 */
export interface ParseIssue {
  repository: RepositoryName
  path: string
  line?: number
  message: string
}

/** What one parser read from one document family. */
export interface ParseResult {
  flows: DocumentedFlow[]
  issues: ParseIssue[]
}
