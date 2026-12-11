import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runCommand } from '../../core/exec/exec.ts'
import type { AdapterOptions, ExtractInput, MergeInput, SubstrateAdapter } from './adapter.ts'
import { parseToolVersion, SubstrateError } from './adapter.ts'

/**
 * The Python substrate tool. Extraction is code-only and skips clustering:
 * the graph is the fact, communities are a later concern. The merge command
 * tags every node with the folder name of its graph, so the extraction output
 * folder must be named after the repository.
 */
export class GraphifyAdapter implements SubstrateAdapter {
  readonly name = 'graphify'
  readonly extractor = 'graphify'
  private readonly env: NodeJS.ProcessEnv | undefined

  constructor(options: AdapterOptions = {}) {
    this.env = options.env
  }

  async version(): Promise<string> {
    const result = await runCommand('graphify', ['--version'], { env: this.env })
    if (result.code !== 0) return 'unknown'
    return parseToolVersion(`${result.stdout}\n${result.stderr}`)
  }

  async extract({ exportDir, outDir }: ExtractInput): Promise<string> {
    rmSync(outDir, { recursive: true, force: true })
    mkdirSync(outDir, { recursive: true })
    // The export is exactly the pinned tree, so .gitignore rules must not be
    // applied again: they would hide tracked files (and the cache's own
    // self-ignore would hide the whole export).
    const args = [
      'extract',
      exportDir,
      '--code-only',
      '--no-cluster',
      '--no-gitignore',
      '--out',
      outDir,
    ]
    const result = await runCommand('graphify', args, { env: this.env })
    if (result.code !== 0) throw new SubstrateError('graphify', args, result)
    return join(outDir, 'graphify-out', 'graph.json')
  }

  async merge({ graphs, outPath }: MergeInput): Promise<string> {
    mkdirSync(dirname(outPath), { recursive: true })
    const args = ['merge-graphs', ...graphs, '--out', outPath]
    const result = await runCommand('graphify', args, { env: this.env })
    if (result.code !== 0) throw new SubstrateError('graphify', args, result)
    return outPath
  }
}
