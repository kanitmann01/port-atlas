import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSeam, type Seam, stubCalls, withoutSubstrate } from '../../cli/seam.test-utils.ts'
import { ExecutableNotFoundError } from '../../core/exec/exec.ts'
import { createSubstrateAdapter, parseToolVersion, SubstrateError } from './adapter.ts'

const seams: Seam[] = []

function seam(options: Parameters<typeof createSeam>[0] = {}): Seam {
  const created = createSeam(options)
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

function writeExport(root: string, name: string, files: Record<string, string>): string {
  const exportDir = join(root, name)
  for (const [file, content] of Object.entries(files)) {
    const path = join(exportDir, file)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  return exportDir
}

describe('parseToolVersion', () => {
  it.each([
    ['graphify 0.9.63\n', '0.9.63'],
    ['graphify-ts v1.2.3-beta.1', '1.2.3-beta.1'],
    ['no digits here', 'no digits here'],
    ['', 'unknown'],
  ])('reads %j as %s', (input, expected) => {
    expect(parseToolVersion(input)).toBe(expected)
  })
})

describe('SubstrateError', () => {
  it('carries the tool, argv, exit code and stderr', () => {
    const error = new SubstrateError('graphify', ['extract', 'x'], {
      code: 2,
      stdout: '',
      stderr: ' boom \n',
    })
    expect(error.message).toContain('graphify extract x failed with exit code 2: boom')
    expect(error).toMatchObject({
      tool: 'graphify',
      exitCode: 2,
      stderr: 'boom',
      args: ['extract', 'x'],
    })
  })
})

describe('graphify adapter', () => {
  it('calls version, extract and merge with the documented argv', async () => {
    const s = seam()
    const adapter = createSubstrateAdapter('graphify', { env: s.env })
    expect(adapter.name).toBe('graphify')
    expect(adapter.extractor).toBe('graphify')
    expect(await adapter.version()).toBe('9.9.9')

    const exportDir = writeExport(s.root, 'export', { 'src/app.py': 'def a():\n  return 1\n' })
    const outDir = join(s.root, 'out', 'agent-desk')
    const graph = await adapter.extract({ exportDir, outDir })
    expect(graph).toBe(join(outDir, 'graphify-out', 'graph.json'))

    const outPath = join(s.root, 'merged.json')
    expect(await adapter.merge({ graphs: [graph], outPath })).toBe(outPath)

    expect(stubCalls(s).map((call) => call.argv)).toEqual([
      ['--version'],
      ['extract', exportDir, '--code-only', '--no-cluster', '--no-gitignore', '--out', outDir],
      ['merge-graphs', graph, '--out', outPath],
    ])
  })

  it('turns a failing tool run into a SubstrateError', async () => {
    const s = seam()
    const adapter = createSubstrateAdapter('graphify', { env: s.env })
    await expect(
      adapter.extract({ exportDir: join(s.root, 'missing'), outDir: join(s.root, 'out') }),
    ).rejects.toBeInstanceOf(SubstrateError)
    await expect(
      adapter.merge({ graphs: [join(s.root, 'missing.json')], outPath: join(s.root, 'm.json') }),
    ).rejects.toBeInstanceOf(SubstrateError)
  })

  it('rejects with ExecutableNotFoundError when the tool is absent', async () => {
    const s = seam()
    const adapter = createSubstrateAdapter('graphify', { env: withoutSubstrate(s) })
    await expect(adapter.version()).rejects.toBeInstanceOf(ExecutableNotFoundError)
  })
})

describe('graphify-ts adapter', () => {
  it('generates inside the output folder and merges graph files in process', async () => {
    const s = seam({ substrate: 'graphify-ts' })
    const adapter = createSubstrateAdapter('graphify-ts', { env: s.env })
    expect(adapter.name).toBe('graphify-ts')
    expect(adapter.extractor).toBe('graphify-ts')
    expect(await adapter.version()).toBe('9.9.9')

    const graphs: string[] = []
    for (const name of ['agent-desk', 'nexuus-bot']) {
      const exportDir = writeExport(s.root, `export-${name}`, { 'src/app.py': `# ${name}\n` })
      graphs.push(await adapter.extract({ exportDir, outDir: join(s.root, 'out', name) }))
    }
    const generate = stubCalls(s).filter((call) => call.argv[0] === 'generate')
    expect(generate).toHaveLength(2)
    expect(generate[0]?.cwd).toBe(join(s.root, 'out', 'agent-desk'))

    const outPath = join(s.root, 'merged.json')
    expect(await adapter.merge({ graphs, outPath })).toBe(outPath)
    const merged = JSON.parse(readFileSync(outPath, 'utf8')) as {
      nodes: Array<{ id: string }>
      links: Array<{ source: string; target: string; relation: string }>
    }
    // Known ids from the stub fixture: the same file in both repositories
    // stays two nodes, tagged by repository.
    expect(merged.nodes.map((node) => node.id)).toEqual([
      'agent-desk::src_app_py',
      'agent-desk::src_app_py_symbol',
      'nexuus-bot::src_app_py',
      'nexuus-bot::src_app_py_symbol',
    ])
    expect(merged.links.map((link) => [link.source, link.relation, link.target])).toEqual([
      ['agent-desk::src_app_py', 'contains', 'agent-desk::src_app_py_symbol'],
      ['nexuus-bot::src_app_py', 'contains', 'nexuus-bot::src_app_py_symbol'],
    ])
  })
})
