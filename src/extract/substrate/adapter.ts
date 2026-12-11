import type { RunResult } from '../../core/exec/exec.ts'
import type { SubstrateName } from '../../shared/contracts.ts'
import { GraphifyAdapter } from './graphify.ts'
import { GraphifyTsAdapter } from './graphify-ts.ts'

export interface ExtractInput {
  /** The exported tree of one pinned commit. */
  exportDir: string
  /**
   * Where the tool writes its graph. The folder is named after the repository,
   * which is the tag the merge attaches to that repository's nodes.
   */
  outDir: string
}

export interface MergeInput {
  graphs: readonly string[]
  outPath: string
}

/** One interface over the code-only substrate extractors. */
export interface SubstrateAdapter {
  readonly name: SubstrateName
  /** Recorded on every node the adapter's output produces. */
  readonly extractor: string
  /** The version the tool reports; `unknown` when it cannot say. */
  version(): Promise<string>
  /** Extract one exported repository; returns the graph file path. */
  extract(input: ExtractInput): Promise<string>
  /** Merge the per-repository graphs; returns the merged graph file path. */
  merge(input: MergeInput): Promise<string>
}

export interface AdapterOptions {
  env?: NodeJS.ProcessEnv | undefined
}

/** The substrate tool ran but failed; the CLI turns this into a coded error. */
export class SubstrateError extends Error {
  readonly tool: string
  readonly args: readonly string[]
  readonly exitCode: number
  readonly stderr: string

  constructor(tool: string, args: readonly string[], result: RunResult) {
    super(
      `${tool} ${args.join(' ')} failed with exit code ${result.code}` +
        (result.stderr.trim() ? `: ${result.stderr.trim()}` : ''),
    )
    this.name = 'SubstrateError'
    this.tool = tool
    this.args = args
    this.exitCode = result.code
    this.stderr = result.stderr.trim()
  }
}

/** Pull a version number out of whatever a tool prints for `--version`. */
export function parseToolVersion(output: string): string {
  const match = output.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/)
  return (
    match?.[0] ?? (output.trim() === '' ? 'unknown' : (output.trim().split('\n')[0] ?? 'unknown'))
  )
}

export function createSubstrateAdapter(
  name: SubstrateName,
  options: AdapterOptions = {},
): SubstrateAdapter {
  switch (name) {
    case 'graphify':
      return new GraphifyAdapter(options)
    case 'graphify-ts':
      return new GraphifyTsAdapter(options)
  }
}
