import { z } from 'zod'
import type { Edge, Node } from '../../../shared/contracts.ts'
import { jsonSchema } from '../../../shared/json.ts'

/** The extractor identity every node carries. */
export const NAME = 'agent-desk-registry'
export const REPO = 'agent-desk'
export const KIND = 'registry'

/** The pin and export a registry adapter reads; the build owns the pin. */
export interface RegistryAdapterInput {
  exportDir: string
  commit: string
}

/** A file the adapter could not read or parse, with where it stopped. */
export interface RegistryIssue {
  path: string
  line?: number
  message: string
}

/** What one registry adapter produced for the build to load. */
export interface RegistryAdapterResult {
  nodes: Node[]
  edges: Edge[]
  issues: RegistryIssue[]
  summary: Record<string, number>
}

/** One Route(...) row as the AST script reports it. */
const astRouteSchema = z.object({
  method: z.string(),
  path: z.string(),
  handler: z.string(),
  line: z.number().int().positive(),
  prefix: z.boolean().optional(),
  arg: z.string().optional(),
  suffix: z.string().optional(),
})
export type AstRoute = z.infer<typeof astRouteSchema>

/** One key/value row of a settings mapping; `expr` when the value is not literal. */
const astEntrySchema = z.object({
  key: z.string(),
  line: z.number().int().positive(),
  value: jsonSchema.optional(),
  expr: z.string().optional(),
})
export type AstEntry = z.infer<typeof astEntrySchema>

/** One register_step(Step(...)) call: the step's name, order and line. */
const astStepSchema = z.object({
  name: z.string(),
  order: z.number().optional(),
  orderExpr: z.string().optional(),
  line: z.number().int().positive(),
})
export type AstStep = z.infer<typeof astStepSchema>

/** A handler's definition, so an Action cites the code it names. */
const astHandlerSchema = z.object({
  name: z.string(),
  path: z.string(),
  line: z.number().int().positive(),
})
export type AstHandler = z.infer<typeof astHandlerSchema>

/** One Python file the AST script read: its facts, or why it could not be read. */
const astFileSchema = z.object({
  path: z.string().min(1),
  routes: z.array(astRouteSchema).optional(),
  toggles: z.array(astEntrySchema).optional(),
  choices: z.array(astEntrySchema).optional(),
  textKeys: z.array(astEntrySchema).optional(),
  steps: z.array(astStepSchema).optional(),
  error: z.string().optional(),
  line: z.number().int().positive().optional(),
})
export type AstFile = z.infer<typeof astFileSchema>

/** The AST script's whole output; the interpreter boundary is untrusted. */
export const astOutputSchema = z.object({
  files: z.array(astFileSchema).optional(),
  handlers: z.array(astHandlerSchema).optional(),
})
export type AstOutput = z.infer<typeof astOutputSchema>

/** What the Python side of the adapter produced. */
export interface PythonFacts {
  astFiles: AstFile[]
  handlers: AstHandler[]
  issues: RegistryIssue[]
}
