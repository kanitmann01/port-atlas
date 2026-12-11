import type { Edge, Node } from '../../../shared/contracts.ts'
import type { Json } from '../../../shared/json.ts'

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
export interface AstRoute {
  method: string
  path: string
  handler: string
  line: number
  prefix?: boolean
  arg?: string
  suffix?: string
}

/** One key/value row of a settings mapping; `expr` when the value is not literal. */
export interface AstEntry {
  key: string
  line: number
  value?: Json
  expr?: string
}

/** One register_step(Step(...)) call: the step's name, order and line. */
export interface AstStep {
  name: string
  order?: number
  orderExpr?: string
  line: number
}

/** A handler's definition, so an Action cites the code it names. */
export interface AstHandler {
  name: string
  path: string
  line: number
}

/** One Python file the AST script read: its facts, or why it could not be read. */
export interface AstFile {
  path: string
  routes?: AstRoute[]
  toggles?: AstEntry[]
  choices?: AstEntry[]
  textKeys?: AstEntry[]
  steps?: AstStep[]
  error?: string
  line?: number
}

/** The AST script's whole output. */
export interface AstOutput {
  files?: AstFile[]
  handlers?: AstHandler[]
}

/** What the Python side of the adapter produced. */
export interface PythonFacts {
  astFiles: AstFile[]
  handlers: AstHandler[]
  issues: RegistryIssue[]
}
