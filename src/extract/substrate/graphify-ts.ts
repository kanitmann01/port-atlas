import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runCommand } from '../../core/exec/exec.ts'
import type { AdapterOptions, ExtractInput, MergeInput, SubstrateAdapter } from './adapter.ts'
import { parseToolVersion, SubstrateError } from './adapter.ts'
import { mergeGraphFiles } from './merge.ts'

/**
 * The MIT alternative. Its `generate` command writes `graphify-out/` under the
 * working directory, so extraction runs with the output folder as cwd. It has
 * no documented merge command, so the merge of its node-link graphs happens
 * in process, tagging nodes with the repository like the Python tool does.
 */
export class GraphifyTsAdapter implements SubstrateAdapter {
  readonly name = 'graphify-ts'
  readonly extractor = 'graphify-ts'
  private readonly env: NodeJS.ProcessEnv | undefined

  constructor(options: AdapterOptions = {}) {
    this.env = options.env
  }

  async version(): Promise<string> {
    const result = await runCommand('graphify-ts', ['--version'], { env: this.env })
    if (result.code !== 0) return 'unknown'
    return parseToolVersion(`${result.stdout}\n${result.stderr}`)
  }

  async extract({ exportDir, outDir }: ExtractInput): Promise<string> {
    rmSync(outDir, { recursive: true, force: true })
    mkdirSync(outDir, { recursive: true })
    const args = ['generate', exportDir]
    const result = await runCommand('graphify-ts', args, { cwd: outDir, env: this.env })
    if (result.code !== 0) throw new SubstrateError('graphify-ts', args, result)
    return join(outDir, 'graphify-out', 'graph.json')
  }

  async merge({ graphs, outPath }: MergeInput): Promise<string> {
    const merged = mergeGraphFiles(graphs)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
    return outPath
  }
}
