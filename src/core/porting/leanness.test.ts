import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assignQueuedItem, enqueueItem } from '../queue/store.ts'
import { requirePortItem, savePortItem } from '../registry/items.ts'
import { computeLeanness, provePortedItem } from './prove.ts'
import { listWorktreeFiles } from './validation-contract.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const roots: string[] = []

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  }
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Seam',
      GIT_AUTHOR_EMAIL: 'seam@example.com',
      GIT_COMMITTER_NAME: 'Seam',
      GIT_COMMITTER_EMAIL: 'seam@example.com',
    },
  }).trim()
}

function initRepo(path: string, files: Record<string, string>): void {
  mkdirSync(path, { recursive: true })
  git(path, 'init', '-q')
  for (const [name, content] of Object.entries(files)) {
    const filePath = join(path, name)
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, content)
  }
  git(path, 'add', '-A')
  git(path, 'commit', '-q', '-m', 'initial')
}

interface PortingConfigFixture {
  sources: { include: string[]; exclude?: string[] }
  validationCommands: Array<{ id?: string; argv: string[]; timeoutMs?: number }>
  generatedArtifacts?: Array<{
    id?: string
    sources: string[]
    artifacts: string[]
    reproduce: string[]
    timeoutMs?: number
  }>
  runtimeTwins?: { patterns: string[]; allow?: string[] }
  compatibility?: {
    requiredPublicApi?: Array<{ path?: string; name?: string; reason?: string }>
  }
  tests?: { command?: string[]; timeoutMs?: number }
}

interface Setup {
  root: string
  configPath: string
  registryDir: string
  cacheDir: string
  source: string
  target: string
  itemId: string
  worktreePath: string
  portingRunId: string
  baseCommit: string
  stubDir: string
  validationScript: string
  passScript: string
}

const PORTED_TS = [
  'export function usedHelper() {',
  '  return 1',
  '}',
  'export function lonelyHelper() {',
  '  return 2',
  '}',
  'export const main = usedHelper() + usedHelper()',
  '',
].join('\n')

const NODE_PASS_1 =
  "console.log('validate ok')\nconsole.log('# pass 1')\nconsole.log('# fail 0')\nconsole.log('# skipped 0')\n"

function setup(): Setup {
  const root = mkdtempSync(join(tmpdir(), 'atlas-leanness-'))
  roots.push(root)
  const registryDir = join(root, 'registry')
  const cacheDir = join(root, '.atlas')
  const configPath = join(root, 'atlas.config.json')
  mkdirSync(join(registryDir, 'items'), { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  const source = join(root, 'agent-desk')
  const target = join(root, 'nexuus-bot')
  initRepo(source, { 'src/app.py': 'def hello(name):\n    return name\n' })
  initRepo(target, { 'src/app.ts': 'export const x = 1\n' })
  const baseCommit = git(target, 'rev-parse', 'HEAD')
  const stubDir = join(root, 'stubs')
  mkdirSync(stubDir, { recursive: true })
  const validationScript = join(stubDir, 'validate.cjs')
  writeFileSync(validationScript, NODE_PASS_1)
  const passScript = join(stubDir, 'pass.cjs')
  writeFileSync(passScript, NODE_PASS_1)
  const contract: PortingConfigFixture = {
    sources: { include: ['src/**/*.ts'], exclude: ['src/**/*.test.ts'] },
    validationCommands: [{ id: 'validate', argv: [process.execPath, validationScript] }],
    generatedArtifacts: [],
    runtimeTwins: { patterns: ['**/*.js'] },
    tests: { command: [process.execPath, validationScript] },
  }
  writeConfig(configPath, contract)
  const itemId = 'F-001'
  savePortItem(registryDir, {
    schemaVersion: 1,
    id: itemId,
    title: 'Port hello',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/src/app.py'],
    links: [],
    tickets: [],
    criteria: {
      revision: 1,
      entries: [
        {
          id: 'hello-works',
          tier: 'tier2',
          currentBehaviour: 'hello greets by name',
          expectedBehaviour: 'hello greets by name',
          evidence: ['agent-desk:File/src/app.py'],
        },
      ],
      advisorNotes: [],
      approval: { revision: 1, by: 'owner', at: ISO },
    },
    proof: {
      behaviourChecks: [],
      tiers: [
        { tier: 'tier0', outcome: 'matched', sourcePointer: 'src0', targetPointer: 'dst0' },
        { tier: 'tier1', outcome: 'matched', sourcePointer: 'src1', targetPointer: 'dst1' },
        { tier: 'tier2', outcome: 'matched', sourcePointer: 'src2', targetPointer: 'dst2' },
        { tier: 'tier3', outcome: 'matched', sourcePointer: 'src3', targetPointer: 'dst3' },
      ],
      exceptions: [],
    },
  })
  enqueueItem({ registryDir, itemId })
  assignQueuedItem({
    registryDir,
    itemId,
    agentId: 'agent-1',
    targetPath: target,
    sourcePath: source,
  })
  const portingRunId = 'run-20261213T000000Z-lean01'
  const worktreePath = join(cacheDir, 'port-worktrees', `F-001-${portingRunId}`)
  git(target, 'worktree', 'add', '-b', `port/F-001-${portingRunId}`, worktreePath, 'HEAD')
  writeFileSync(join(worktreePath, 'src', 'ported.ts'), PORTED_TS)
  writeFileSync(
    join(worktreePath, 'src', 'ported.test.ts'),
    'export const testValue = 1\nexport const testOther = 2\n',
  )
  writeFileSync(join(worktreePath, 'src', 'app.ts'), 'export const x = 1\nexport const y = 2\n')
  const runFolder = join(cacheDir, 'runs', portingRunId)
  mkdirSync(runFolder, { recursive: true })
  writeFileSync(
    join(runFolder, 'outcome.json'),
    `${JSON.stringify(
      {
        runId: portingRunId,
        itemId,
        agentId: 'agent-1',
        runnerName: 'claude',
        model: null,
        outcome: 'succeeded',
        worktreePath,
        branch: `port/F-001-${portingRunId}`,
        baseCommit,
        sourceCommit: null,
        agentCommitted: false,
        changedFiles: ['src/app.ts', 'src/ported.test.ts', 'src/ported.ts'],
        diffStat: '',
        targetDirty: false,
        targetStatus: [],
        sourceFiles: [],
        transcriptPath: join(runFolder, 'transcript.jsonl'),
        runFolder,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return {
    root,
    configPath,
    registryDir,
    cacheDir,
    source,
    target,
    itemId,
    worktreePath,
    portingRunId,
    baseCommit,
    stubDir,
    validationScript,
    passScript,
  }
}

function writeConfig(configPath: string, contract: PortingConfigFixture): void {
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        repositories: [
          {
            name: 'agent-desk',
            path: 'agent-desk',
            role: 'source',
            github: { owner: 'acme', name: 'agent-desk' },
          },
          {
            name: 'nexuus-bot',
            path: 'nexuus-bot',
            role: 'target',
            github: { owner: 'acme', name: 'nexuus-bot' },
          },
        ],
        adapters: { substrate: 'graphify' },
        runner: 'hermes',
        porting: { authoritativeImplementation: contract },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
}

function currentContract(s: Setup): PortingConfigFixture {
  const parsed = JSON.parse(readFileSync(s.configPath, 'utf8')) as {
    porting: { authoritativeImplementation: PortingConfigFixture }
  }
  return parsed.porting.authoritativeImplementation
}

function setContract(s: Setup, contract: PortingConfigFixture): void {
  writeConfig(s.configPath, contract)
}

function writeWorktreeFile(s: Setup, path: string, content: string): void {
  const absolute = join(s.worktreePath, path)
  mkdirSync(dirname(absolute), { recursive: true })
  writeFileSync(absolute, content)
}

async function runProve(
  s: Setup,
  options: { runId: string; testCommand?: string[] },
): Promise<Awaited<ReturnType<typeof provePortedItem>>> {
  const command = options.testCommand ?? [process.execPath, s.passScript]
  return provePortedItem({
    registryDir: s.registryDir,
    cacheDir: s.cacheDir,
    itemId: s.itemId,
    testCommand: command,
    runId: options.runId,
  })
}

describe('normalized leanness measurement (D41 / issue #200)', () => {
  it('counts a hand-maintained runtime twin as production overhead and excludes it from authored code', async () => {
    const s = setup()
    const contract = currentContract(s)
    setContract(s, {
      ...contract,
      sources: { include: ['src/**/*.{ts,js}'], exclude: ['src/**/*.test.ts'] },
      runtimeTwins: { patterns: ['**/*.js'] },
    })
    writeWorktreeFile(s, 'src/ported.js', 'module.exports = 1\n')
    const result = await runProve(s, { runId: 'run-lean-twin' })
    expect(result.outcome).toBe('passed')
    const normalized = result.leanness.normalized
    expect(normalized).toBeDefined()
    expect(normalized?.finalTree.authoredImplementation).toEqual({ files: 2, lines: 9 })
    expect(normalized?.finalTree.duplicateImplementations).toEqual({ files: 1, lines: 1 })
    expect(normalized?.productionOverhead).toEqual({
      duplicateImplementations: [
        {
          path: 'src/ported.js',
          duplicateOf: 'src/ported.ts',
          reason: 'runtime-twin',
          lines: 1,
        },
      ],
      duplicateImplementationLines: 1,
    })
    expect(normalized?.diffChurn.duplicateImplementations).toEqual({ added: 1, deleted: 0 })
    const item = requirePortItem(s.registryDir, s.itemId)
    expect(item.proof?.leanness?.normalized?.finalTree.authoredImplementation.files).toBe(2)
    expect(item.proof?.leanness?.normalized?.snapshot.headCommit).toBe(result.headCommit)
    expect(item.proof?.leanness?.normalized?.snapshot.treeHash).toBe(result.treeHash)
  })

  it('measures an undeclared twin as overhead when leanness runs directly (E1 still refuses proof)', async () => {
    const s = setup()
    const contract = currentContract(s)
    writeWorktreeFile(s, 'src/ported.js', 'module.exports = 1\n')
    const files = listWorktreeFiles(s.worktreePath)
    const computed = await computeLeanness(s.worktreePath, s.baseCommit, process.env, {
      contract,
      worktreeFiles: files,
    })
    expect(computed.normalized?.productionOverhead.duplicateImplementations).toEqual([
      {
        path: 'src/ported.js',
        duplicateOf: 'src/ported.ts',
        reason: 'runtime-twin',
        lines: 1,
      },
    ])
    await expect(runProve(s, { runId: 'run-lean-undeclared' })).rejects.toMatchObject({
      code: 'ATLAS_PROVING_UNDECLARED_RUNTIME_DUPLICATE',
    })
  })

  it('excludes declared generated artifacts from authored code and reports them separately', async () => {
    const s = setup()
    const artifactRel = 'dist/ported.out'
    const sourceContent = readFileSync(join(s.worktreePath, 'src', 'ported.ts'), 'utf8')
    const expected = `GENERATED\n${sourceContent}`
    writeWorktreeFile(s, artifactRel, expected)
    const builder = join(s.stubDir, 'build.cjs')
    writeFileSync(
      builder,
      "const fs = require('node:fs')\nconst path = require('node:path')\nconst source = fs.readFileSync(process.argv[2], 'utf8')\nfs.mkdirSync(path.dirname(process.argv[3]), { recursive: true })\nfs.writeFileSync(process.argv[3], 'GENERATED\\n' + source)\nconsole.log('built')\n",
    )
    const contract = currentContract(s)
    setContract(s, {
      ...contract,
      generatedArtifacts: [
        {
          id: 'runtime-build',
          sources: ['src/ported.ts'],
          artifacts: ['dist/**/*.out'],
          reproduce: [process.execPath, builder, 'src/ported.ts', artifactRel],
        },
      ],
    })
    const result = await runProve(s, { runId: 'run-lean-generated' })
    expect(result.outcome).toBe('passed')
    const lines = 8
    expect(result.leanness.normalized?.finalTree.generatedArtifacts).toEqual({
      files: 1,
      lines,
    })
    expect(result.leanness.normalized?.finalTree.authoredImplementation).toEqual({
      files: 2,
      lines: 9,
    })
    expect(result.leanness.normalized?.diffChurn.generatedArtifacts).toEqual({
      added: lines,
      deleted: 0,
    })
    expect(result.leanness.normalized?.diffChurn.authoredImplementation).toEqual({
      added: 8,
      deleted: 0,
    })
    expect(result.authoritativeValidation.generatedArtifacts).toHaveLength(1)
  })

  it('separates documentation, configuration, tests and cumulative diff churn from authored implementation', async () => {
    const s = setup()
    // Replace the one base app.ts line with two lines: two added, one deleted.
    writeWorktreeFile(s, 'src/app.ts', 'export const z = 3\nexport const y = 2\n')
    writeWorktreeFile(s, 'README.md', 'readme line one\nreadme line two\n')
    writeWorktreeFile(s, 'docs/guide.md', 'guide one\nguide two\nguide three\n')
    writeWorktreeFile(s, 'config/app.json', '{\n  "enabled": true\n}\n')
    const result = await runProve(s, { runId: 'run-lean-categories' })
    expect(result.outcome).toBe('passed')
    const normalized = result.leanness.normalized
    expect(normalized?.finalTree).toMatchObject({
      authoredImplementation: { files: 2, lines: 9 },
      tests: { files: 1, lines: 2 },
      documentation: { files: 2, lines: 5 },
      configuration: { files: 1, lines: 3 },
      generatedArtifacts: { files: 0, lines: 0 },
      duplicateImplementations: { files: 0, lines: 0 },
    })
    expect(normalized?.diffChurn.authoredImplementation).toEqual({ added: 9, deleted: 1 })
    expect(normalized?.diffChurn.tests).toEqual({ added: 2, deleted: 0 })
    expect(normalized?.diffChurn.documentation).toEqual({ added: 5, deleted: 0 })
    expect(normalized?.diffChurn.configuration).toEqual({ added: 3, deleted: 0 })
    expect(normalized?.diffChurn.total).toEqual({ added: 19, deleted: 1 })
    // Legacy productionLoc stays the non-test total (authored + docs + config).
    expect(result.leanness.productionLoc).toBe(18)
    expect(result.leanness.testLoc).toBe(2)
  })

  it('counts aliases, wrappers, duplicated constructors, duplicate declarations/exports and unused placeholders', async () => {
    const s = setup()
    const contract = currentContract(s)
    setContract(s, {
      ...contract,
      compatibility: {
        requiredPublicApi: [
          { name: 'keepAlias', reason: 'documented compatibility API' },
          { path: 'src/required/**', reason: 'published module' },
        ],
      },
    })
    writeWorktreeFile(
      s,
      'src/surface.ts',
      [
        'export function greet(name: string): string {',
        "  return 'hi ' + name",
        '}',
        'export const oldGreet = greet',
        'export const keepAlias = greet',
        'export function wrapGreet(name: string): string {',
        '  return greet(name)',
        '}',
        'export function makeThing(name: string): Thing {',
        '  return new Thing(name)',
        '}',
        'export function placeholderThing() {}',
        "export const used = wrapGreet('a') + wrapGreet('b') + oldGreet('c') + keepAlias('d') + makeThing('e')",
        '',
      ].join('\n'),
    )
    writeWorktreeFile(s, 'src/a.ts', 'export function sharedDupe() {\n  return 1\n}\n')
    writeWorktreeFile(s, 'src/b.ts', 'export function sharedDupe() {\n  return 2\n}\n')
    writeWorktreeFile(s, 'src/re1.ts', "export { greet as legacyGreet } from './surface.ts'\n")
    writeWorktreeFile(s, 'src/re2.ts', "export { greet as legacyGreet } from './other.ts'\n")
    writeWorktreeFile(s, 'src/required/index.ts', 'export const requiredAlias = greet\n')

    const result = await runProve(s, { runId: 'run-lean-compat' })
    expect(result.outcome).toBe('passed')
    const normalized = result.leanness.normalized
    const surface = normalized?.compatibilitySurface
    expect(surface?.aliases.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(['oldGreet', 'keepAlias', 'requiredAlias']),
    )
    expect(surface?.wrappers.some((entry) => entry.name === 'wrapGreet')).toBe(true)
    expect(
      surface?.duplicatedConstructors.some(
        (entry) => entry.name === 'makeThing' && entry.target === 'Thing',
      ),
    ).toBe(true)
    expect(surface?.unusedPlaceholders.some((entry) => entry.name === 'placeholderThing')).toBe(
      true,
    )
    expect(surface?.requiredPublicApi.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(['keepAlias', 'requiredAlias']),
    )
    const aliasKeep = surface?.aliases.find((entry) => entry.name === 'keepAlias')
    expect(aliasKeep?.required).toBe(true)
    expect(aliasKeep?.declaration).toContain('compatibility.requiredPublicApi name:keepAlias')
    const aliasOld = surface?.aliases.find((entry) => entry.name === 'oldGreet')
    expect(aliasOld?.required).toBe(false)
    expect(surface?.unnecessary.some((entry) => entry.name === 'oldGreet')).toBe(true)
    expect(surface?.unnecessary.some((entry) => entry.name === 'keepAlias')).toBe(false)
    expect(normalized?.helpers.singleUse).toEqual(result.leanness.singleUseHelpers)
    expect(normalized?.helpers.unused).toEqual(
      expect.arrayContaining(['lonelyHelper', 'placeholderThing']),
    )
    expect(
      normalized?.helpers.duplicateDeclarations.some((entry) => entry.name === 'sharedDupe'),
    ).toBe(true)
    expect(normalized?.helpers.duplicateExports.some((entry) => entry.name === 'sharedDupe')).toBe(
      true,
    )
    expect(normalized?.helpers.duplicateExports.some((entry) => entry.name === 'legacyGreet')).toBe(
      true,
    )
  })

  it('classifies non-TypeScript sources and generated artifacts through config patterns alone', async () => {
    const s = setup()
    rmSync(join(s.worktreePath, 'src', 'ported.ts'))
    rmSync(join(s.worktreePath, 'src', 'ported.test.ts'))
    rmSync(join(s.worktreePath, 'src', 'app.ts'))
    writeWorktreeFile(s, 'src/module.lang', 'def greet(name):\n    return name\n')
    writeWorktreeFile(s, 'src/module.test.lang', 'check one\ncheck two\n')
    writeWorktreeFile(s, 'README.md', 'readme\n')
    writeWorktreeFile(s, 'settings.yaml', 'enabled: true\nmode: safe\n')
    const contract = currentContract(s)
    setContract(s, {
      ...contract,
      sources: { include: ['src/**/*.lang'], exclude: ['src/**/*.test.lang'] },
      runtimeTwins: { patterns: ['**/*.alt'] },
    })
    const result = await runProve(s, { runId: 'run-lean-generic' })
    expect(result.outcome).toBe('passed')
    expect(result.leanness.normalized?.finalTree.authoredImplementation).toEqual({
      files: 1,
      lines: 2,
    })
    expect(result.leanness.normalized?.finalTree.tests).toEqual({ files: 1, lines: 2 })
    expect(result.leanness.normalized?.finalTree.documentation).toEqual({ files: 1, lines: 1 })
    expect(result.leanness.normalized?.finalTree.configuration).toEqual({ files: 1, lines: 2 })
    expect(result.leanness.normalized?.diffChurn.authoredImplementation).toEqual({
      added: 2,
      deleted: 0,
    })
    expect(result.authoritativeValidation.implementationRevision.authoritativeSourceCount).toBe(1)
  })
})
