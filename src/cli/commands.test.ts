import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CACHE_DIR, CONFIG_FILE, loadWorkspace, REGISTRY_DIR } from '../core/workspace/config.ts'
import { buildGraph } from '../extract/build.ts'
import {
  createSeam,
  git,
  openSeamStore,
  parseJson,
  runInProcess,
  type Seam,
  type SeamOptions,
  stubCalls,
  withoutSubstrate,
} from './seam.test-utils.ts'
import { usageText } from './usage.ts'

const seams: Seam[] = []

function seam(options: SeamOptions = {}): Seam {
  const created = createSeam(options)
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

interface BuildJson {
  buildId: string
  substrate: string
  substrateVersion?: string
  repositories: Array<{ name: string; role: string; commit: string; outcome: string }>
  nodes: number
  edges: number
  byRepo: Record<string, { nodes: number; edges: number }>
  replacedBuilds: number
  imports?: Array<{
    repository: string
    path: string
    sha256: string
    commit: string
    addedToCommit: string
    nodes: number
    edges: number
    proposedNodes: number
    proposedEdges: number
    hyperedges: number
    hyperedgeIds: string[]
    skippedNodes: number
    skippedEdges: number
    skippedIds: string[]
    merge: {
      nodes: { kept: number; merged: number; replaced: number; displaced: number }
      edges: { kept: number; merged: number; replaced: number; displaced: number }
    }
    displacedIds: string[]
    replacedIds: string[]
  }>
  warnings?: Array<{ extractor: string; path: string; line?: number; message: string }>
  importWarnings?: Array<{ what: string; count: number; ids: string[] }>
}

interface StatusJson {
  build: { id: string; substrate: string; substrateVersion?: string } | null
  stale: boolean
  repositories: Array<{
    name: string
    role: string
    pinnedCommit: string | null
    head: string | null
    stale: boolean
    nodes: number
    edges: number
    byExtractor: Record<string, { nodes: number; edges: number }>
    importedNodes: number
    importedEdges: number
  }>
}

async function init(s: Seam, extra: string[] = []): Promise<void> {
  const result = await runInProcess(s, [
    'init',
    '--source',
    s.source,
    '--target',
    s.target,
    '--owner',
    'acme',
    ...extra,
  ])
  expect(result.code).toBe(0)
}

async function build(s: Seam, extra: string[] = []): Promise<BuildJson> {
  const result = await runInProcess(s, ['build', '--json', ...extra])
  expect(result.code, result.stderr).toBe(0)
  return parseJson<BuildJson>(result)
}

function head(path: string): string {
  return git(path, 'rev-parse', 'HEAD')
}

function commit(path: string, file: string, content: string): string {
  writeFileSync(join(path, file), content)
  git(path, 'add', '-A')
  git(path, 'commit', '-q', '-m', 'change')
  return head(path)
}

describe('atlas usage', () => {
  it('prints usage and exits non-zero without arguments', async () => {
    const s = seam()
    const result = await runInProcess(s, [])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('Usage:')
    expect(result.stdout).toBe('')
  })

  it('names no particular project pair in the usage text (#66)', () => {
    const text = usageText()
    expect(text).not.toContain('agent-desk')
    expect(text).not.toContain('nexuus-bot')
    expect(text).toContain('--source <path>')
    expect(text).toContain('--target <path>')
  })

  it('prints usage and exits zero with --help', async () => {
    const s = seam()
    const result = await runInProcess(s, ['--help'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('init')
    expect(result.stdout).toContain('--source-commit')
  })

  it.each([
    ['an unknown command', ['nope']],
    ['an unknown flag', ['status', '--frobnicate']],
    ['an unknown substrate', ['init', '--substrate', 'graphify-py']],
    ['a flag without its value', ['init', '--source']],
    ['a stray argument', ['status', 'extra']],
    ['a repeated flag', ['status', '--json', '--json']],
    ['a value on a switch', ['status', '--json=false']],
  ])('rejects %s with exit code 2', async (_name, args) => {
    const s = seam()
    const result = await runInProcess(s, args)
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('ATLAS_USAGE')
    expect(result.stderr).toContain('atlas --help')
  })

  it('prints a usage error as JSON with --json', async () => {
    const s = seam()
    const result = await runInProcess(s, ['nope', '--json'])
    expect(result.code).toBe(2)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; why: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_USAGE')
    expect(payload.error.message).toContain('nope')
    expect(payload.error.why).toContain('command line')
    expect(payload.error.preserved).toContain('nothing was changed')
  })
})

describe('atlas init', { timeout: 30_000 }, () => {
  it('creates the registry, the ignored cache and a config with relative paths', async () => {
    const s = seam()
    const result = await runInProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--owner',
      'acme',
      '--json',
    ])
    expect(result.code).toBe(0)
    const payload = parseJson<{
      created: boolean
      config: string
      registry: string
      cache: string
      repositories: Array<{ name: string; path: string; role: string; github: unknown }>
      adapters: { substrate: string }
      runner: string
    }>(result)

    expect(payload).toMatchObject({
      created: true,
      config: CONFIG_FILE,
      registry: REGISTRY_DIR,
      cache: CACHE_DIR,
      adapters: { substrate: 'graphify' },
      runner: 'hermes',
    })
    expect(existsSync(join(s.workspace, CONFIG_FILE))).toBe(true)
    expect(existsSync(join(s.workspace, REGISTRY_DIR))).toBe(true)
    expect(existsSync(join(s.workspace, CACHE_DIR, '.gitignore'))).toBe(true)
    expect(readFileSync(join(s.workspace, CACHE_DIR, '.gitignore'), 'utf8')).toContain('*')
    expect(payload.repositories).toEqual([
      {
        name: 'agent-desk',
        path: '../agent-desk',
        role: 'source',
        github: { owner: 'acme', name: 'agent-desk' },
      },
      {
        name: 'nexuus-bot',
        path: '../nexuus-bot',
        role: 'target',
        github: { owner: 'acme', name: 'nexuus-bot' },
      },
    ])
  })

  it('keeps the existing configuration when run again', async () => {
    const s = seam()
    await init(s, ['--substrate', 'graphify-ts'])
    const before = readFileSync(join(s.workspace, CONFIG_FILE), 'utf8')
    const result = await runInProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--owner',
      'other',
      '--json',
    ])
    expect(result.code).toBe(0)
    expect(parseJson<{ created: boolean }>(result).created).toBe(false)
    expect(readFileSync(join(s.workspace, CONFIG_FILE), 'utf8')).toBe(before)
  })

  it('refuses one folder for both roles and names it', async () => {
    const s = seam()
    const result = await runInProcess(s, [
      'init',
      '--source',
      '.',
      '--target',
      '.',
      '--owner',
      'acme',
      '--json',
    ])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; why: string; fix: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_CONFIG_INVALID')
    expect(payload.error.message).toContain(s.workspace)
    expect(payload.error.why).toBeDefined()
    expect(payload.error.fix).toContain('different folders')
    expect(payload.error.preserved).toContain('nothing was changed')
    expect(existsSync(join(s.workspace, CONFIG_FILE))).toBe(false)
  })

  it.runIf(process.platform === 'win32')(
    'refuses one folder spelled with different drive-letter case',
    async () => {
      const s = seam()
      const repo = join(s.root, 'repo')
      mkdirSync(repo)
      const mixed = repo.split('\\').join('/')
      const upper = mixed.replace(
        /^([A-Za-z]):/,
        (_match, drive: string) => `${drive.toUpperCase()}:`,
      )
      const lower = mixed.replace(
        /^([A-Za-z]):/,
        (_match, drive: string) => `${drive.toLowerCase()}:`,
      )
      const result = await runInProcess(s, [
        'init',
        '--source',
        upper,
        '--target',
        lower,
        '--owner',
        'acme',
      ])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('ATLAS_CONFIG_INVALID')
      expect(result.stderr).toContain('same folder')
      expect(result.stderr).toContain(upper)
      expect(result.stderr).toContain(lower)
    },
  )

  it('requires both repository paths when creating a workspace', async () => {
    const s = seam()
    const result = await runInProcess(s, ['init', '--owner', 'acme', '--json'])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; fix: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_CONFIG_INVALID')
    expect(payload.error.fix).toContain('--source <path>')
    expect(payload.error.fix).toContain('--target <path>')
    expect(payload.error.preserved).toContain('nothing was changed')
    expect(existsSync(join(s.workspace, CONFIG_FILE))).toBe(false)
  })

  it('reads the GitHub owner and name from the origin remote', async () => {
    const s = seam()
    git(s.source, 'remote', 'add', 'origin', 'https://github.com/kanitmann01/agent-desk.git')
    git(s.target, 'remote', 'add', 'origin', 'git@github.com:kanitmann01/nexuus-bot.git')
    const result = await runInProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--json',
    ])
    expect(result.code).toBe(0)
    const payload = parseJson<{ repositories: Array<{ github: unknown }> }>(result)
    expect(payload.repositories.map((repository) => repository.github)).toEqual([
      { owner: 'kanitmann01', name: 'agent-desk' },
      { owner: 'kanitmann01', name: 'nexuus-bot' },
    ])
  })

  it('names a missing repository and what to do', async () => {
    const s = seam()
    const result = await runInProcess(s, [
      'init',
      '--source',
      'missing-repo',
      '--target',
      s.target,
      '--owner',
      'acme',
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('error ATLAS_REPO_MISSING')
    expect(result.stderr).toContain('missing-repo')
    expect(result.stderr).toContain('fix:')
    expect(result.stderr).toContain('preserved: nothing was changed')
  })

  it('defaults the recorded names from the repository folder names', async () => {
    const s = seam()
    const sourceFolder = join(s.root, 'src-a')
    const targetFolder = join(s.root, 'tgt-b')
    mkdirSync(sourceFolder)
    mkdirSync(targetFolder)
    const result = await runInProcess(s, [
      'init',
      '--source',
      sourceFolder,
      '--target',
      targetFolder,
      '--owner',
      'acme',
      '--json',
    ])
    expect(result.code).toBe(0)
    const payload = parseJson<{
      repositories: Array<{ name: string; role: string; github: { name: string } }>
    }>(result)
    expect(payload.repositories.map((repository) => repository.name)).toEqual(['src-a', 'tgt-b'])
    expect(payload.repositories.map((repository) => repository.github.name)).toEqual([
      'src-a',
      'tgt-b',
    ])
  })

  it('accepts a repository folder whose name is not a safe segment when a name is given', async () => {
    const s = seam()
    const unsafe = join(s.root, 'bad name')
    mkdirSync(unsafe)
    const result = await runInProcess(s, [
      'init',
      '--source',
      unsafe,
      '--target',
      s.target,
      '--source-name',
      'legacy-app',
      '--owner',
      'acme',
      '--json',
    ])
    expect(result.code).toBe(0)
    const payload = parseJson<{ repositories: Array<{ name: string }> }>(result)
    expect(payload.repositories[0]?.name).toBe('legacy-app')
  })

  it('reports missing git from the origin lookup, not a missing remote', async () => {
    const s = seam()
    const result = await runInProcess(
      s,
      ['init', '--source', s.source, '--target', s.target, '--json'],
      { ...s.env, PATH: s.stubDir },
    )
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; fix: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_GIT_MISSING')
    expect(payload.error.fix).toContain('Install git')
    expect(payload.error.preserved).toContain('nothing was changed')
  })

  it('asks for --owner when a repository has no GitHub remote', async () => {
    const s = seam()
    const result = await runInProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--json',
    ])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; fix: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_CONFIG_INVALID')
    expect(payload.error.fix).toContain('--owner')
    expect(payload.error.preserved).toContain('nothing was changed')
  })
})

describe('atlas build', { timeout: 30_000 }, () => {
  it('builds through a stub whose directory contains spaces', async () => {
    const s = seam({ spacedPaths: true })
    await init(s)
    const payload = await build(s)
    expect(payload.nodes).toBeGreaterThan(0)
    const extract = stubCalls(s).find((call) => call.argv[0] === 'extract')
    expect(extract?.argv).toEqual([
      'extract',
      join(s.workspace, CACHE_DIR, 'repos', 'agent-desk', head(s.source)),
      '--code-only',
      '--no-cluster',
      '--no-gitignore',
      '--out',
      join(s.workspace, CACHE_DIR, 'graph', 'agent-desk'),
    ])
  })

  it('pins HEAD, extracts the exports with the adapter flags, merges and loads the graph', async () => {
    const s = seam()
    await init(s)
    const result = await runInProcess(s, ['build', '--json'])
    expect(result.code, result.stderr).toBe(0)
    const payload = parseJson<BuildJson>(result)
    const sourceHead = head(s.source)
    const targetHead = head(s.target)

    expect(payload.repositories).toEqual([
      { name: 'agent-desk', role: 'source', commit: sourceHead, outcome: 'built' },
      { name: 'nexuus-bot', role: 'target', commit: targetHead, outcome: 'built' },
    ])
    expect(payload.substrate).toBe('graphify')
    expect(payload.substrateVersion).toBe('9.9.9')
    expect(payload.nodes).toBeGreaterThan(0)
    expect(payload.edges).toBeGreaterThan(0)
    expect(payload.byRepo['agent-desk']?.nodes).toBeGreaterThan(0)
    expect(payload.byRepo['nexuus-bot']?.nodes).toBeGreaterThan(0)
    expect(payload.replacedBuilds).toBe(0)

    const calls = stubCalls(s)
    const extractCalls = calls.filter((call) => call.argv[0] === 'extract')
    expect(extractCalls).toHaveLength(2)
    expect(extractCalls[0]?.argv).toEqual([
      'extract',
      join(s.workspace, CACHE_DIR, 'repos', 'agent-desk', sourceHead),
      '--code-only',
      '--no-cluster',
      '--no-gitignore',
      '--out',
      join(s.workspace, CACHE_DIR, 'graph', 'agent-desk'),
    ])
    expect(extractCalls[1]?.argv[1]).toBe(
      join(s.workspace, CACHE_DIR, 'repos', 'nexuus-bot', targetHead),
    )
    const mergeCall = calls.find((call) => call.argv[0] === 'merge-graphs')
    expect(mergeCall?.argv).toEqual([
      'merge-graphs',
      join(s.workspace, CACHE_DIR, 'graph', 'agent-desk', 'graphify-out', 'graph.json'),
      join(s.workspace, CACHE_DIR, 'graph', 'nexuus-bot', 'graphify-out', 'graph.json'),
      '--out',
      join(s.workspace, CACHE_DIR, 'graph', 'merged.json'),
    ])

    const store = openSeamStore(s)
    try {
      const current = store.currentBuild()
      expect(current?.metadata.substrate).toBe('graphify')
      expect(current?.metadata.substrateVersion).toBe('9.9.9')
      expect(current?.metadata.repos['agent-desk']).toMatchObject({
        commit: sourceHead,
        outcome: 'built',
      })
      expect(current?.metadata.repos['nexuus-bot']).toMatchObject({
        commit: targetHead,
        outcome: 'built',
      })
      expect(store.stats().nodes.total).toBe(payload.nodes)
      expect(store.stats().edges.total).toBe(payload.edges)
      expect(store.listNodes().nodes.every((node) => node.extractor === 'graphify')).toBe(true)
    } finally {
      store.close()
    }
  })

  it('exports the pinned tree, not uncommitted working-tree changes', async () => {
    const s = seam()
    await init(s)
    const sourceHead = head(s.source)
    const committed = 'def hello(name):\n    return "hi " + name\n'
    writeFileSync(join(s.source, 'src/app.py'), 'def hello(name):\n    return "edited "\n')
    writeFileSync(join(s.source, 'src/untracked.py'), 'def extra():\n    return 1\n')
    await build(s)

    const exportDir = join(s.workspace, CACHE_DIR, 'repos', 'agent-desk', sourceHead)
    expect(readFileSync(join(exportDir, 'src/app.py'), 'utf8').replace(/\r\n/g, '\n')).toBe(
      committed,
    )
    expect(existsSync(join(exportDir, 'src/untracked.py'))).toBe(false)
  })

  it('pins a given commit instead of HEAD', async () => {
    const s = seam()
    await init(s)
    const first = head(s.source)
    const second = commit(s.source, 'src/app.py', 'def hello():\n    return "second"\n')
    expect(second).not.toBe(first)

    const payload = await build(s, ['--source-commit', first])
    expect(payload.repositories[0]).toMatchObject({ name: 'agent-desk', commit: first })
    expect(payload.repositories[1]).toMatchObject({ name: 'nexuus-bot', commit: head(s.target) })

    const exported = readFileSync(
      join(s.workspace, CACHE_DIR, 'repos', 'agent-desk', first, 'src/app.py'),
      'utf8',
    )
    expect(exported).toContain('hi ')
  })

  it('gives identical counts for the same pin and replaces the earlier build', async () => {
    const s = seam()
    await init(s)
    const first = await build(s)
    const second = await build(s)

    expect(second.nodes).toBe(first.nodes)
    expect(second.edges).toBe(first.edges)
    expect(second.replacedBuilds).toBe(1)
    expect(second.buildId).not.toBe(first.buildId)

    const store = openSeamStore(s)
    try {
      const builds = store.listBuilds()
      expect(builds).toHaveLength(1)
      expect(builds[0]?.id).toBe(second.buildId)
    } finally {
      store.close()
    }
  })

  it('leaves an approved ontology untouched on a rebuild', async () => {
    const s = seam()
    await init(s)
    const ontologyFile = join(s.workspace, REGISTRY_DIR, 'ontology.json')
    // Sorted keys, as the registry writer prints it; the content is a sentinel.
    const approved = `${JSON.stringify({
      approval: { at: '2026-12-11T10:00:00.000Z', by: 'owner' },
      relations: [],
      schemaVersion: 1,
      types: [{ definition: 'A product surface', name: 'Screen' }],
      version: 1,
    })}\n`
    writeFileSync(ontologyFile, approved)

    await build(s)
    expect(readFileSync(ontologyFile, 'utf8')).toBe(approved)
    await build(s)
    expect(readFileSync(ontologyFile, 'utf8')).toBe(approved)
  })

  it('keeps the full error anatomy when the merged graph is malformed', async () => {
    const s = seam()
    await init(s)
    await build(s)
    const result = await runInProcess(s, ['build', '--json'], {
      ...s.env,
      ATLAS_STUB_BAD_MERGE: '1',
    })
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; why: string; fix: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_GRAPH_INVALID')
    expect(payload.error.why).toContain('nodes')
    expect(payload.error.fix).toBeDefined()
    expect(payload.error.preserved).toContain('is still current')
  })

  it('names git and how to get it when git is not installed', async () => {
    const s = seam()
    await init(s)
    const result = await runInProcess(s, ['build', '--json'], { ...s.env, PATH: s.stubDir })
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; fix: string }
    }
    expect(payload.error.code).toBe('ATLAS_GIT_MISSING')
    expect(payload.error.message).toContain('git')
    expect(payload.error.fix).toContain('Install git')
  })

  it('rebuilds after the cache folder is deleted, with the same counts', async () => {
    const s = seam()
    await init(s)
    const first = await build(s)
    rmSync(join(s.workspace, CACHE_DIR), { recursive: true, force: true })
    const second = await build(s)
    expect(second.nodes).toBe(first.nodes)
    expect(second.edges).toBe(first.edges)
  })

  it('reports a corrupt database as a coded error with a fix', async () => {
    const s = seam()
    await init(s)
    await build(s)
    corruptDatabase(s)
    const result = await runInProcess(s, ['build', '--json'])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; fix: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_STORE_UNREADABLE')
    expect(payload.error.fix).toContain('Delete the cache folder')
    expect(payload.error.preserved).toContain('left in place')
  })

  it('prints the warnings key in main shape for a build without an import', async () => {
    const s = seam()
    await init(s)
    const payload = await build(s)
    expect(payload.warnings).toEqual(expect.any(Array))
    for (const warning of payload.warnings ?? []) {
      expect(warning).toEqual(
        expect.objectContaining({
          extractor: expect.any(String),
          path: expect.any(String),
          message: expect.any(String),
        }),
      )
    }
    expect(payload.importWarnings).toBeUndefined()
  })

  it('keeps the previous build current when a repository path is missing', async () => {
    const s = seam()
    await init(s)
    const first = await build(s)
    renameSync(s.source, `${s.source}-gone`)

    const result = await runInProcess(s, ['build', '--json'])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_REPO_MISSING')
    expect(payload.error.message).toContain('agent-desk')
    expect(payload.error.preserved).toContain('is still current')

    const store = openSeamStore(s)
    try {
      expect(store.currentBuild()?.id).toBe(first.buildId)
      expect(store.listBuilds()).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('fails on an unknown commit and keeps the previous build current', async () => {
    const s = seam()
    await init(s)
    const first = await build(s)
    const result = await runInProcess(s, ['build', '--source-commit', 'deadbeef'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('error ATLAS_COMMIT_UNKNOWN')
    expect(result.stderr).toContain('deadbeef')
    expect(result.stderr).toContain('preserved: the previous build')

    const store = openSeamStore(s)
    try {
      expect(store.currentBuild()?.id).toBe(first.buildId)
    } finally {
      store.close()
    }
  })

  it('names the substrate tool and how to install or switch it when it is absent', async () => {
    const s = seam()
    await init(s)
    const first = await build(s)
    const result = await runInProcess(s, ['build', '--json'], withoutSubstrate(s))
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; fix: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_SUBSTRATE_MISSING')
    expect(payload.error.message).toContain('graphify')
    expect(payload.error.fix).toContain('uv tool install graphifyy')
    expect(payload.error.fix).toContain('graphify-ts')
    expect(payload.error.preserved).toContain('is still current')

    const store = openSeamStore(s)
    try {
      expect(store.currentBuild()?.id).toBe(first.buildId)
    } finally {
      store.close()
    }
  })

  it('builds through the graphify-ts adapter when the workspace selects it', async () => {
    const s = seam({ substrate: 'graphify-ts' })
    await init(s, ['--substrate', 'graphify-ts'])
    const payload = await build(s)
    expect(payload.substrate).toBe('graphify-ts')
    expect(payload.nodes).toBeGreaterThan(0)

    const calls = stubCalls(s)
    const generate = calls.find((call) => call.argv[0] === 'generate')
    expect(generate?.argv).toEqual([
      'generate',
      join(s.workspace, CACHE_DIR, 'repos', 'agent-desk', head(s.source)),
    ])
    expect(generate?.cwd).toBe(join(s.workspace, CACHE_DIR, 'graph', 'agent-desk'))

    const store = openSeamStore(s)
    try {
      expect(store.currentBuild()?.metadata.substrate).toBe('graphify-ts')
      expect(store.listNodes().nodes.every((node) => node.extractor === 'graphify-ts')).toBe(true)
    } finally {
      store.close()
    }
  })

  it('fails before writing when no workspace was initialised', async () => {
    const s = seam()
    const result = await runInProcess(s, ['build'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('error ATLAS_WORKSPACE_NOT_INITIALISED')
    expect(result.stderr).toContain('atlas init')
    expect(result.stderr).toContain('preserved: nothing was changed')
  })
})

describe('atlas build --import', { timeout: 30_000 }, () => {
  const IMPORT_FIXTURE = join(
    import.meta.dirname,
    '..',
    'extract',
    'substrate',
    '__fixtures__',
    'import-seam.json',
  )
  const IMPORT_SHA = '9aae19e296934eed57e876056c88cbaa7b5c4b3f126a08d6c469c918d119c728'

  /** Put the import fixture beside the workspace and return its workspace-relative path. */
  function placeImport(s: Seam): string {
    writeFileSync(join(s.root, 'import-seam.json'), readFileSync(IMPORT_FIXTURE))
    return '../import-seam.json'
  }

  it('refuses an import for a repository that is not configured, before building', async () => {
    const s = seam()
    await init(s)
    const args = ['--import', 'other=graph.json', '--import-commit', 'other=deadbeef']
    const result = await runInProcess(s, ['build', ...args])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('ATLAS_USAGE')
    expect(result.stderr).toContain('other')
    expect(result.stderr).toContain('not configured')

    const json = await runInProcess(s, ['build', '--json', ...args])
    expect(json.code).toBe(2)
    const payload = JSON.parse(json.stderr) as {
      error: { code: string; message: string; why: string; fix: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_USAGE')
    expect(payload.error.message).toContain('not configured')
    expect(payload.error.why).toContain('agent-desk')
    expect(payload.error.fix).toContain('--import')
    expect(payload.error.preserved).toContain('nothing was built')
  })

  it('imports a graph per repository and records the file, digest and commit', async () => {
    const s = seam()
    await init(s)
    const relative = placeImport(s)
    const sourceHead = head(s.source)

    const payload = await build(s, [
      '--import',
      `agent-desk=${relative}`,
      '--import-commit',
      `agent-desk=${sourceHead}`,
    ])
    expect(payload.imports).toEqual([
      {
        repository: 'agent-desk',
        path: relative,
        sha256: IMPORT_SHA,
        commit: sourceHead,
        addedToCommit: sourceHead,
        nodes: 3,
        edges: 2,
        proposedNodes: 2,
        proposedEdges: 1,
        hyperedges: 1,
        hyperedgeIds: ['idea_group'],
        skippedNodes: 0,
        skippedEdges: 0,
        skippedIds: [],
        merge: {
          nodes: { kept: 3, merged: 3, replaced: 0, displaced: 3 },
          edges: { kept: 2, merged: 1, replaced: 0, displaced: 1 },
        },
        displacedIds: [
          'agent-desk:File/src/app.py',
          'agent-desk:File/src/util.py',
          'agent-desk:Symbol/src_app_py_symbol',
          'agent-desk:File/src/app.py|imports|agent-desk:File/src/util.py',
        ],
        replacedIds: [],
      },
    ])

    const store = openSeamStore(s)
    try {
      expect(store.currentBuild()?.metadata.imports).toEqual([
        { repository: 'agent-desk', path: relative, sha256: IMPORT_SHA, commit: sourceHead },
      ])
    } finally {
      store.close()
    }
  })

  it('prints one warning for the records an import merge set aside', async () => {
    const s = seam()
    await init(s)
    const relative = placeImport(s)
    const result = await runInProcess(s, [
      'build',
      '--import',
      `agent-desk=${relative}`,
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ])
    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toContain(
      'warning    import agent-desk: kept 3/2 nodes/edges, merged 3/1 (base kept 3/1, import replaced 0/0)',
    )
    expect(result.stderr).toContain('warning    import agent-desk: 1 hyperedge skipped')

    const json = await runInProcess(s, [
      'build',
      '--json',
      '--import',
      `agent-desk=${relative}`,
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ])
    expect(json.code, json.stderr).toBe(0)
    expect(parseJson<BuildJson>(json).importWarnings).toEqual([
      {
        what: 'import agent-desk: hyperedges have no binary edge form',
        count: 1,
        ids: ['idea_group'],
      },
      {
        what: 'import agent-desk: records already in the build kept their code-only record',
        count: 4,
        ids: [
          'agent-desk:File/src/app.py',
          'agent-desk:File/src/util.py',
          'agent-desk:Symbol/src_app_py_symbol',
          'agent-desk:File/src/app.py|imports|agent-desk:File/src/util.py',
        ],
      },
    ])
  })

  it('refuses an import whose artifact names a different commit', async () => {
    const s = seam()
    await init(s)
    const sourceHead = head(s.source)
    const targetHead = head(s.target)
    writeFileSync(
      join(s.root, 'named.json'),
      JSON.stringify({
        built_at_commit: targetHead,
        nodes: [{ id: 'n1', label: 'n()', _callable: true, _origin: 'ast' }],
        links: [],
      }),
    )
    const result = await runInProcess(s, [
      'build',
      '--json',
      '--import',
      'agent-desk=../named.json',
      '--import-commit',
      `agent-desk=${sourceHead}`,
    ])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; why: string; fix: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_IMPORT_COMMIT_MISMATCH')
    expect(payload.error.message).toContain('commit')
    expect(payload.error.why).toContain(targetHead)
    expect(payload.error.why).toContain(sourceHead)
    expect(payload.error.fix).toContain('--import-commit')
    expect(payload.error.preserved).toContain('nothing: there was no previous build')
  })

  it('names the commit the import was made at and the commit it was added to', async () => {
    const s = seam()
    await init(s)
    const earlier = head(s.source)
    const later = commit(s.source, 'src/app.py', 'def hello():\n    return "later"\n')
    writeFileSync(
      join(s.root, 'named.json'),
      JSON.stringify({
        built_at_commit: earlier,
        nodes: [{ id: 'n1', label: 'n()', _callable: true, _origin: 'ast' }],
        links: [],
      }),
    )
    const args = [
      '--import',
      'agent-desk=../named.json',
      '--import-commit',
      `agent-desk=${earlier}`,
    ]
    const payload = await build(s, args)
    expect(payload.imports?.[0]).toMatchObject({ commit: earlier, addedToCommit: later })

    const text = await runInProcess(s, ['build', ...args])
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain(earlier.slice(0, 7))
    expect(text.stdout).toContain(later.slice(0, 7))
  })

  it('counts imported rows separately, and a build without the import drops them', async () => {
    const s = seam()
    await init(s)
    const relative = placeImport(s)
    const sourceHead = head(s.source)

    const plain = await build(s)
    const plainNodes = plain.byRepo['agent-desk']?.nodes ?? 0
    const plainEdges = plain.byRepo['agent-desk']?.edges ?? 0
    const plainStatus = parseJson<StatusJson>(await runInProcess(s, ['status', '--json']))
    expect(plainStatus.repositories[0]).toMatchObject({
      nodes: plainNodes,
      edges: plainEdges,
      importedNodes: 0,
      importedEdges: 0,
    })

    await build(s, [
      '--import',
      `agent-desk=${relative}`,
      '--import-commit',
      `agent-desk=${sourceHead}`,
    ])
    const imported = parseJson<StatusJson>(await runInProcess(s, ['status', '--json']))
    expect(imported.repositories[0]).toMatchObject({
      nodes: plainNodes + 3,
      edges: plainEdges + 2,
      importedNodes: 3,
      importedEdges: 2,
    })
    expect(imported.repositories[1]).toMatchObject({ importedNodes: 0, importedEdges: 0 })

    const text = await runInProcess(s, ['status'])
    expect(text.stdout).toContain(`nodes ${plainNodes + 3}`)
    expect(text.stdout).toContain(`code ${plainNodes}`)
    expect(text.stdout).toContain('imported 3/2')

    // The same pin rebuilt without the import replaces the build, so the
    // imported counts disappear and the code-only counts stay the same.
    await build(s)
    const after = parseJson<StatusJson>(await runInProcess(s, ['status', '--json']))
    expect(after.repositories[0]).toMatchObject({
      nodes: plainNodes,
      edges: plainEdges,
      importedNodes: 0,
      importedEdges: 0,
    })
    const afterText = await runInProcess(s, ['status'])
    expect(afterText.stdout).not.toContain('imported')
  })

  it('counts the import as a progress step', async () => {
    const s = seam()
    await init(s)
    const relative = placeImport(s)
    const workspace = loadWorkspace(s.workspace)
    const events: Array<{ phase: string; done: number; total: number }> = []
    await buildGraph({
      workspace,
      imports: [{ repository: 'agent-desk', path: relative, commit: head(s.source) }],
      onProgress: (event) => events.push(event),
      env: s.env,
    })
    expect(events.every((event) => event.total === 7)).toBe(true)
    expect(events).toContainEqual({ phase: 'Importing the graph', done: 6, total: 7 })
    expect(events.at(-1)).toEqual({ phase: 'Loading the graph', done: 7, total: 7 })
  })

  it('keeps the code-only record when both sides produce it', async () => {
    const s = seam()
    await init(s)
    const relative = placeImport(s)
    await build(s, [
      '--import',
      `agent-desk=${relative}`,
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ])

    const store = openSeamStore(s)
    try {
      // The substrate stub writes this File as parsed code; the import also
      // has it, as a model-written description. One row, and it is code-only.
      const util = store.getNodes(['agent-desk:File/src/util.py'])
      expect(util).toHaveLength(1)
      expect(util[0]).toMatchObject({ provenance: 'parsed' })
      expect(store.listNodes({ imported: true, q: 'src_util_py' }).total).toBe(0)

      // The edge both sides produce is one code-only edge too.
      const imports = store
        .getEdgesOf('agent-desk:File/src/app.py', 'out')
        .filter((edge) => edge.relation === 'imports')
      expect(imports).toHaveLength(1)
      expect(imports[0]?.provenance).toBe('parsed')
      expect(store.importedCountsByRepo()).toEqual({
        'agent-desk': { importedNodes: 3, importedEdges: 2 },
      })
    } finally {
      store.close()
    }
  })

  it('loads a model-produced record as a proposal with an honest kind', async () => {
    const s = seam()
    await init(s)
    const relative = placeImport(s)
    await build(s, [
      '--import',
      `agent-desk=${relative}`,
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ])

    const store = openSeamStore(s)
    try {
      const concepts = store.listNodes({ imported: true, kind: 'Concept' }).nodes
      expect(concepts).toHaveLength(1)
      expect(concepts[0]).toMatchObject({
        provenance: 'proposed',
        extractor: 'graphify-import',
        label: 'One idea the model found',
      })
      const docs = store.listNodes({ imported: true, kind: 'Doc' }).nodes
      expect(docs).toHaveLength(1)
      expect(docs[0]).toMatchObject({ provenance: 'proposed', file: 'README.md' })
      const proposedEdges = store
        .getEdgesOf('agent-desk:Concept/idea_1', 'out')
        .filter((edge) => edge.provenance === 'proposed')
      expect(proposedEdges).toHaveLength(1)
      expect(proposedEdges[0]?.relation).toBe('documented_in')
    } finally {
      store.close()
    }
  })

  it('keeps an imported edge attached when its endpoint loses to a code-only node', async () => {
    const s = seam()
    await init(s)
    writeFileSync(
      join(s.root, 'attach.json'),
      JSON.stringify({
        nodes: [
          { id: 'src_app_py', label: 'app.py', source_file: 'src/app.py', _origin: 'ast' },
          {
            id: 'login_helper',
            label: 'login_helper()',
            source_file: 'src/auth.py',
            _callable: true,
            _origin: 'ast',
          },
        ],
        links: [
          {
            source: 'login_helper',
            target: 'src_app_py',
            relation: 'references',
            confidence: 'EXTRACTED',
            _origin: 'ast',
          },
        ],
      }),
    )
    await build(s, [
      '--import',
      'agent-desk=../attach.json',
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ])

    const store = openSeamStore(s)
    try {
      // The import's File record lost to the code-only one.
      const file = store.getNodes(['agent-desk:File/src/app.py'])
      expect(file).toHaveLength(1)
      expect(file[0]?.extractor).toBe('graphify')
      // Its edge is still attached to the surviving node.
      expect(store.getEdgesOf('agent-desk:File/src/app.py', 'in')).toEqual([
        expect.objectContaining({
          source: 'agent-desk:Symbol/login_helper',
          target: 'agent-desk:File/src/app.py',
          relation: 'references',
          provenance: 'parsed',
        }),
      ])
      expect(store.importedCountsByRepo()).toEqual({
        'agent-desk': { importedNodes: 1, importedEdges: 1 },
      })
    } finally {
      store.close()
    }
  })

  it('requires --import-commit with every --import', async () => {
    const s = seam()
    await init(s)
    const result = await runInProcess(s, ['build', '--import', 'agent-desk=graph.json'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('ATLAS_USAGE')
    expect(result.stderr).toContain('--import-commit')
  })

  it('refuses the same repository twice for one flag', async () => {
    const s = seam()
    await init(s)
    const result = await runInProcess(s, [
      'build',
      '--import',
      'agent-desk=a.json',
      '--import',
      'agent-desk=b.json',
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('ATLAS_USAGE')
    expect(result.stderr).toContain('appears twice')
  })

  it('fails on an unknown import commit and keeps the previous build current', async () => {
    const s = seam()
    await init(s)
    const relative = placeImport(s)
    const first = await build(s)

    const result = await runInProcess(s, [
      'build',
      '--json',
      '--import',
      `agent-desk=${relative}`,
      '--import-commit',
      'agent-desk=deadbeef',
    ])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_COMMIT_UNKNOWN')
    expect(payload.error.message).toContain('deadbeef')
    expect(payload.error.message).toContain('agent-desk')
    expect(payload.error.preserved).toContain('is still current')

    const store = openSeamStore(s)
    try {
      expect(store.currentBuild()?.id).toBe(first.buildId)
    } finally {
      store.close()
    }
  })

  it('fails on an import file that is not JSON', async () => {
    const s = seam()
    await init(s)
    writeFileSync(join(s.root, 'broken.json'), '{not json')
    const result = await runInProcess(s, [
      'build',
      '--json',
      '--import',
      'agent-desk=../broken.json',
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; why: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_IMPORT_INVALID')
    expect(payload.error.message).toContain('not valid JSON')
    expect(payload.error.why).toContain('broken.json')
    expect(payload.error.preserved).toContain('nothing: there was no previous build')
  })

  it('accepts an import file that starts with a byte order mark', async () => {
    const s = seam()
    await init(s)
    writeFileSync(
      join(s.root, 'bom.json'),
      `\uFEFF${JSON.stringify({
        nodes: [{ id: 'bom_node', label: 'bom()', _callable: true, _origin: 'ast' }],
        links: [],
      })}`,
    )
    const payload = await build(s, [
      '--import',
      'agent-desk=../bom.json',
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ])
    expect(payload.imports?.[0]).toMatchObject({ repository: 'agent-desk', nodes: 1, edges: 0 })
  })

  it('refuses an import file whose own nodes are tagged with another repository', async () => {
    const s = seam()
    await init(s)
    writeFileSync(
      join(s.root, 'foreign.json'),
      JSON.stringify({
        nodes: Array.from({ length: 12 }, (_, index) => ({
          id: `nexuus-bot::n${index}`,
          repo: 'nexuus-bot',
          label: `n${index}`,
        })),
        links: [],
      }),
    )
    const result = await runInProcess(s, [
      'build',
      '--json',
      '--import',
      'agent-desk=../foreign.json',
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; why: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_IMPORT_INVALID')
    expect(payload.error.message).toContain('agent-desk')
    expect(payload.error.message).toContain('nexuus-bot')
    expect(payload.error.why).toContain('nexuus-bot::n0')
    expect(payload.error.why).toContain('and 9 more')
    expect(payload.error.preserved).toContain('nothing: there was no previous build')
  })

  it('fails on a missing import file and keeps the previous build current', async () => {
    const s = seam()
    await init(s)
    const first = await build(s)

    const result = await runInProcess(s, [
      'build',
      '--json',
      '--import',
      'agent-desk=missing.json',
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; why: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_IMPORT_INVALID')
    expect(payload.error.message).toContain('agent-desk')
    expect(payload.error.why).toContain('missing.json')
    expect(payload.error.preserved).toContain('is still current')

    const store = openSeamStore(s)
    try {
      expect(store.currentBuild()?.id).toBe(first.buildId)
    } finally {
      store.close()
    }
  })

  it('fails on a dangling imported edge, naming the edge and endpoint', async () => {
    const s = seam()
    await init(s)
    const first = await build(s)
    writeFileSync(
      join(s.root, 'dangling.json'),
      JSON.stringify({
        nodes: [{ id: 'a', label: 'a()', _callable: true, _origin: 'ast' }],
        links: [
          {
            source: 'a',
            target: 'gone',
            relation: 'calls',
            confidence: 'EXTRACTED',
            _origin: 'ast',
          },
        ],
      }),
    )

    const result = await runInProcess(s, [
      'build',
      '--json',
      '--import',
      'agent-desk=../dangling.json',
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; why: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_IMPORT_DANGLING')
    expect(payload.error.message).toContain('a -> gone')
    expect(payload.error.message).toContain('calls')
    expect(payload.error.why).toContain('gone')
    expect(payload.error.preserved).toContain('is still current')

    const store = openSeamStore(s)
    try {
      expect(store.currentBuild()?.id).toBe(first.buildId)
    } finally {
      store.close()
    }
  })

  it('gives identical counts for two builds of the same pin and import', async () => {
    const s = seam()
    await init(s)
    const relative = placeImport(s)
    const args = [
      '--import',
      `agent-desk=${relative}`,
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ]
    const first = await build(s, args)
    const second = await build(s, args)
    expect(second.nodes).toBe(first.nodes)
    expect(second.edges).toBe(first.edges)
    expect(second.imports).toEqual(first.imports)
  })

  it('refuses an import when the substrate is graphify-ts', async () => {
    const s = seam({ substrate: 'graphify-ts' })
    await init(s, ['--substrate', 'graphify-ts'])
    const relative = placeImport(s)
    const result = await runInProcess(s, [
      'build',
      '--json',
      '--import',
      `agent-desk=${relative}`,
      '--import-commit',
      `agent-desk=${head(s.source)}`,
    ])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as { error: { code: string; message: string } }
    expect(payload.error.code).toBe('ATLAS_IMPORT_UNSUPPORTED')
    expect(payload.error.message).toContain('graphify-ts')
  })
})

describe('atlas status', { timeout: 30_000 }, () => {
  it('reports pin, head, counts and staleness per repository, and flips to stale', async () => {
    const s = seam()
    await init(s)
    const built = await build(s)

    const fresh = await runInProcess(s, ['status', '--json'])
    expect(fresh.code).toBe(0)
    const freshReport = parseJson<StatusJson>(fresh)
    expect(freshReport.stale).toBe(false)
    expect(freshReport.build?.id).toBe(built.buildId)
    // Counted by hand from the stub substrate: two files per repository give
    // four nodes (file + symbol each) and three edges (two contains, one
    // imports). The Tier 2 file pairing (ticket #148 review) adds one
    // `ports_to` edge from the paired source file, attributed to the
    // source repository, so the source counts four edges.
    expect(freshReport.repositories[0]).toMatchObject({
      name: 'agent-desk',
      role: 'source',
      pinnedCommit: head(s.source),
      head: head(s.source),
      stale: false,
      nodes: 4,
      edges: 4,
    })
    expect(freshReport.repositories[1]).toMatchObject({ nodes: 4, edges: 3 })
    expect(freshReport.repositories[0]?.byExtractor).toEqual({
      graphify: { nodes: 4, edges: 4 },
    })
    expect(freshReport.repositories[1]?.byExtractor).toEqual({
      graphify: { nodes: 4, edges: 3 },
    })
    const freshText = await runInProcess(s, ['status'])
    expect(freshText.stdout).toContain('graphify')

    commit(
      s.target,
      'src/route.ts',
      `export function route(path: string): string {\n  return \`r \${path}\`\n}\n`,
    )
    const stale = await runInProcess(s, ['status'])
    expect(stale.code).toBe(0)
    expect(stale.stdout).toContain('nexuus-bot')
    expect(stale.stdout).toContain('stale')
    expect(stale.stdout).toContain(head(s.target).slice(0, 7))
    expect(stale.stdout).toContain(head(s.source).slice(0, 7))

    const staleJson = parseJson<StatusJson>(await runInProcess(s, ['status', '--json']))
    expect(staleJson.stale).toBe(true)
    expect(staleJson.repositories[0]?.stale).toBe(false)
    expect(staleJson.repositories[1]?.stale).toBe(true)
    expect(staleJson.repositories[1]?.head).toBe(head(s.target))
  })

  it('refuses a hand-edited config that points both roles at one folder', async () => {
    const s = seam()
    await init(s)
    const config = JSON.parse(readFileSync(join(s.workspace, CONFIG_FILE), 'utf8')) as {
      repositories: Array<{ path: string }>
    }
    const first = config.repositories[0]
    const second = config.repositories[1]
    if (first === undefined || second === undefined) throw new Error('expected two repositories')
    second.path = first.path
    writeFileSync(join(s.workspace, CONFIG_FILE), JSON.stringify(config))

    const result = await runInProcess(s, ['status', '--json'])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as { error: { code: string; message: string } }
    expect(payload.error.code).toBe('ATLAS_CONFIG_INVALID')
    expect(payload.error.message).toContain('same folder')
  })

  it('reports an empty workspace state before the first build', async () => {
    const s = seam()
    await init(s)
    const result = await runInProcess(s, ['status', '--json'])
    expect(result.code).toBe(0)
    const report = parseJson<StatusJson>(result)
    expect(report.build).toBeNull()
    expect(report.stale).toBe(true)
    expect(report.repositories.map((repository) => repository.pinnedCommit)).toEqual([null, null])
    expect(report.repositories.map((repository) => repository.nodes)).toEqual([0, 0])
    const text = await runInProcess(s, ['status'])
    expect(text.stdout).toContain('none (run atlas build)')
  })

  it('reports a corrupt database with a code and a fix', async () => {
    const s = seam()
    await init(s)
    await build(s)
    corruptDatabase(s)
    const result = await runInProcess(s, ['status', '--json'])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as { error: { code: string; fix: string } }
    expect(payload.error.code).toBe('ATLAS_STORE_UNREADABLE')
    expect(payload.error.fix).toContain('Delete the cache folder')
  })
})

function corruptDatabase(s: Seam): void {
  for (const name of ['graph.db', 'graph.db-wal', 'graph.db-shm']) {
    rmSync(join(s.workspace, CACHE_DIR, name), { force: true })
  }
  writeFileSync(join(s.workspace, CACHE_DIR, 'graph.db'), 'this is not a database')
}
