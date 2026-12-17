import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import {
  CACHE_DIR,
  CONFIG_FILE,
  initWorkspace,
  loadWorkspace,
  MAX_TIMEOUT_MS,
  REGISTRY_DIR,
  relativeToWorkspace,
  repositoryByRole,
  repositoryPath,
  samePath,
  workspaceConfigSchema,
} from './config.ts'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'port-atlas-ws-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function makeRepo(name: string): string {
  const path = join(dir, name)
  mkdirSync(path, { recursive: true })
  return path
}

describe('workspaceConfigSchema', () => {
  const repository = (role: 'source' | 'target') => ({
    name: role === 'source' ? 'agent-desk' : 'nexuus-bot',
    path: `../${role}`,
    role,
    github: { owner: 'acme', name: role },
  })
  const valid = {
    schemaVersion: 1,
    repositories: [repository('source'), repository('target')],
    adapters: { substrate: 'graphify' },
    runner: 'hermes',
  }

  it('accepts one source and one target', () => {
    expect(workspaceConfigSchema.parse(valid).repositories).toHaveLength(2)
  })

  it('accepts a non-default adapter kind selection per slot', () => {
    const parsed = workspaceConfigSchema.parse({
      ...valid,
      adapters: { substrate: 'graphify', sourceRegistry: 'source-registry-alias' },
    })
    expect(parsed.adapters.sourceRegistry).toBe('source-registry-alias')
  })

  it('rejects an unknown adapter kind naming the kind', () => {
    const parsed = workspaceConfigSchema.safeParse({
      ...valid,
      adapters: { substrate: 'graphify', sourceRegistry: 'bogus-kind' },
    })
    expect(parsed.success).toBe(false)
    if (!parsed.success) {
      expect(JSON.stringify(parsed.error.issues)).toContain('bogus-kind')
    }
  })

  it('accepts the authoritative implementation validation contract with argv arrays', () => {
    const parsed = workspaceConfigSchema.parse({
      ...valid,
      porting: {
        checkKind: 'integration',
        authoritativeImplementation: {
          sources: { include: ['src/**/*.rs'], exclude: ['src/**/*.test.rs'] },
          validationCommands: [
            { id: 'typecheck', argv: ['cargo', 'check'], timeoutMs: 60000 },
            { argv: ['custom-validator', '--strict'] },
          ],
          generatedArtifacts: [
            {
              id: 'bundle',
              sources: ['src/**/*.rs'],
              artifacts: ['dist/**/*.wasm'],
              reproduce: ['cargo', 'build', '--release'],
              timeoutMs: 300000,
            },
          ],
          runtimeTwins: { patterns: ['dist/**/*.wasm', '**/*.js'], allow: ['docs/**'] },
          tests: { command: ['cargo', 'test'], timeoutMs: 120000 },
        },
      },
    })
    expect(parsed.porting?.authoritativeImplementation?.sources.include).toEqual(['src/**/*.rs'])
    expect(parsed.porting?.authoritativeImplementation?.validationCommands).toHaveLength(2)
  })

  it('accepts an existing workspace config without the new contract', () => {
    const parsed = workspaceConfigSchema.parse({
      ...valid,
      porting: { testCommand: ['node', '--test'] },
    })
    expect(parsed.porting?.authoritativeImplementation).toBeUndefined()
    expect(parsed.porting?.testCommand).toEqual(['node', '--test'])
  })

  it('requires runtimeTwins or generatedArtifacts with a clear error', () => {
    const parsed = workspaceConfigSchema.safeParse({
      ...valid,
      porting: {
        authoritativeImplementation: {
          sources: { include: ['src/**/*.ts'] },
          validationCommands: [{ argv: ['node', 'check.js'] }],
          tests: { command: ['node', 'test.js'] },
        },
      },
    })
    expect(parsed.success).toBe(false)
    if (!parsed.success) {
      expect(JSON.stringify(parsed.error.issues)).toContain('runtimeTwins.patterns')
      expect(JSON.stringify(parsed.error.issues)).toContain('generatedArtifacts')
    }
  })

  it.each([
    ['a shell string test command', { porting: { testCommand: 'node --test' } }],
    [
      'a shell string validation argv',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'] },
            validationCommands: [{ argv: 'npm run typecheck' }],
          },
        },
      },
    ],
    [
      'empty validation commands',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'] },
            validationCommands: [],
          },
        },
      },
    ],
    [
      'an empty source include list',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: [] },
            validationCommands: [{ argv: ['node', 'check.js'] }],
          },
        },
      },
    ],
    [
      'an absolute source pattern',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['/tmp/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'] }],
          },
        },
      },
    ],
    [
      'a parent traversal pattern',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['../src/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'] }],
          },
        },
      },
    ],
    [
      'an empty reproduce command',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'] }],
            generatedArtifacts: [
              { sources: ['src/**/*.ts'], artifacts: ['dist/**/*.js'], reproduce: [] },
            ],
          },
        },
      },
    ],
    [
      'no runtimeTwins and no generatedArtifacts',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'] }],
            tests: { command: ['node', 'test.js'] },
          },
        },
      },
    ],
    [
      'a pattern selecting .git metadata',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['.git/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'] }],
            runtimeTwins: { patterns: ['**/*.js'] },
          },
        },
      },
    ],
    [
      'an unknown contract key',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'] }],
            language: 'typescript',
          },
        },
      },
    ],
    [
      'an unknown nested contract key',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'], typo: true },
            validationCommands: [{ argv: ['node', 'check.js'] }],
          },
        },
      },
    ],
    [
      'an unknown validation command key',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'], shell: true }],
          },
        },
      },
    ],
    [
      'duplicate source patterns',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts', 'src/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'] }],
          },
        },
      },
    ],
    [
      'overlapping source include and exclude patterns',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'], exclude: ['src/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'] }],
          },
        },
      },
    ],
    [
      'duplicate runtimeTwins patterns',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'] }],
            runtimeTwins: { patterns: ['**/*.js', '**/*.js'] },
          },
        },
      },
    ],
    [
      'a timeout above the Node timer limit',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'], timeoutMs: MAX_TIMEOUT_MS + 1 }],
          },
        },
      },
    ],
    [
      'a generated artifact timeout above the Node timer limit',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'] }],
            generatedArtifacts: [
              {
                sources: ['src/**/*.ts'],
                artifacts: ['dist/**/*.js'],
                reproduce: ['node', 'build.js'],
                timeoutMs: MAX_TIMEOUT_MS + 1,
              },
            ],
          },
        },
      },
    ],
    [
      'a tests timeout above the Node timer limit',
      {
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'] },
            validationCommands: [{ argv: ['node', 'check.js'] }],
            tests: { command: ['node', 'test.js'], timeoutMs: MAX_TIMEOUT_MS + 1 },
          },
        },
      },
    ],
  ])('rejects the validation contract with %s', (_name, value) => {
    expect(workspaceConfigSchema.safeParse({ ...valid, ...value }).success).toBe(false)
  })

  it('accepts a renamed pair beside the built-in names', () => {
    const renamed = {
      schemaVersion: 1,
      repositories: [
        { ...repository('target'), name: 'shiny-app' },
        { ...repository('source'), name: 'legacy-app' },
      ],
      adapters: { substrate: 'graphify-ts' },
      runner: 'opencode',
    }
    const parsed = workspaceConfigSchema.parse(renamed)
    expect(parsed.repositories.map((item) => [item.role, item.name])).toEqual([
      ['target', 'shiny-app'],
      ['source', 'legacy-app'],
    ])
    expect(parsed.adapters).toEqual({ substrate: 'graphify-ts' })
  })

  it.each([
    ['no repositories', { ...valid, repositories: [] }],
    ['two sources', { ...valid, repositories: [repository('source'), repository('source')] }],
    [
      'a source named like the target',
      {
        ...valid,
        repositories: [{ ...repository('source'), name: 'nexuus-bot' }, repository('target')],
      },
    ],
    [
      'a target named like the source',
      {
        ...valid,
        repositories: [repository('source'), { ...repository('target'), name: 'agent-desk' }],
      },
    ],
    ['an unknown substrate', { ...valid, adapters: { substrate: 'other' } }],
    ['an empty runner', { ...valid, runner: '' }],
    ['a wrong schema version', { ...valid, schemaVersion: 2 }],
    [
      'a name with a colon',
      {
        ...valid,
        repositories: [{ ...repository('source'), name: 'bad:name' }, repository('target')],
      },
    ],
    [
      'a name with a slash',
      {
        ...valid,
        repositories: [{ ...repository('source'), name: 'bad/name' }, repository('target')],
      },
    ],
    [
      'a name with a space',
      {
        ...valid,
        repositories: [{ ...repository('source'), name: 'bad name' }, repository('target')],
      },
    ],
    [
      'an empty name',
      {
        ...valid,
        repositories: [{ ...repository('source'), name: '' }, repository('target')],
      },
    ],
    [
      'the reserved shared name',
      {
        ...valid,
        repositories: [{ ...repository('source'), name: 'shared' }, repository('target')],
      },
    ],
    [
      'the reserved item name',
      {
        ...valid,
        repositories: [repository('source'), { ...repository('target'), name: 'item' }],
      },
    ],
    [
      'an empty path',
      {
        ...valid,
        repositories: [{ ...repository('source'), path: '' }, repository('target')],
      },
    ],
    [
      'a whitespace path',
      {
        ...valid,
        repositories: [{ ...repository('source'), path: '   ' }, repository('target')],
      },
    ],
  ])('rejects %s', (_name, value) => {
    expect(workspaceConfigSchema.safeParse(value).success).toBe(false)
  })
})

describe('samePath', () => {
  it.each([
    ['D:/some/repo', 'd:/some/repo', 'win32', true],
    ['D:/some/repo', 'D:/other/repo', 'win32', false],
    ['/some/repo', '/some/repo', 'linux', true],
    ['/some/repo', '/some/Repo', 'linux', false],
  ])('%s and %s on %s is %s', (a, b, platform, expected) => {
    expect(samePath(a, b, platform as NodeJS.Platform)).toBe(expected)
  })

  it.runIf(process.platform === 'win32')('sees a junction as the same folder', () => {
    const real = join(dir, 'real')
    const link = join(dir, 'link')
    mkdirSync(real)
    symlinkSync(real, link, 'junction')
    expect(samePath(real, link)).toBe(true)
  })
})

describe('workspace paths', () => {
  it('stores relative paths with forward slashes and resolves them back', () => {
    const stored = relativeToWorkspace(dir, join(dir, 'nested', 'repo'))
    expect(stored).toBe('nested/repo')
    expect(relativeToWorkspace(dir, dir)).toBe('.')
  })

  it('resolves a configured repository against the workspace root', async () => {
    const source = makeRepo('agent-desk')
    const target = makeRepo('nexuus-bot')
    const { workspace } = await initWorkspace({
      root: dir,
      source,
      target,
      owner: 'acme',
    })
    const sourceConfig = repositoryByRole(workspace.config, 'source')
    expect(repositoryPath(workspace, sourceConfig)).toBe(source)
  })

  it('throws a coded error with the full anatomy when a role is missing', async () => {
    const { workspace } = await initWorkspace({
      root: dir,
      source: makeRepo('agent-desk'),
      target: makeRepo('nexuus-bot'),
      owner: 'acme',
    })
    const broken = {
      ...workspace.config,
      repositories: workspace.config.repositories.filter((repo) => repo.role === 'source'),
    }
    const error = catchAtlasError(() => repositoryByRole(broken, 'target'))
    expect(error).toBeInstanceOf(AtlasError)
    expect(error.code).toBe(ATLAS_CODES.configInvalid)
    expect(error.why).toContain('target')
    expect(error.fix).toBeDefined()
    expect(error.preserved).toBeDefined()
  })
})

describe('initWorkspace and loadWorkspace', () => {
  it('creates the folders and config once, and keeps them on a second run', async () => {
    const source = makeRepo('agent-desk')
    const target = makeRepo('nexuus-bot')
    const first = await initWorkspace({ root: dir, source, target, owner: 'acme' })
    expect(first.created).toBe(true)
    expect(existsSync(join(dir, REGISTRY_DIR))).toBe(true)
    expect(existsSync(join(dir, CACHE_DIR, '.gitignore'))).toBe(true)
    const before = readFileSync(join(dir, CONFIG_FILE), 'utf8')
    expect(JSON.parse(before)).toMatchObject({ adapters: { substrate: 'graphify' } })

    const second = await initWorkspace({
      root: dir,
      source: 'elsewhere',
      target: 'elsewhere',
      owner: 'other',
      substrate: 'graphify-ts',
    })
    expect(second.created).toBe(false)
    expect(readFileSync(join(dir, CONFIG_FILE), 'utf8')).toBe(before)
    expect(loadWorkspace(dir).config).toEqual(first.workspace.config)
  })

  it('reads the GitHub owner from the injected origin reader, letting --owner win', async () => {
    const source = makeRepo('agent-desk')
    const target = makeRepo('nexuus-bot')
    const readOrigin = async (path: string) => ({
      owner: 'remote-owner',
      name: path.split(/[\\/]/).at(-1) ?? 'remote',
    })
    const overridden = await initWorkspace({ root: dir, source, target, owner: 'acme', readOrigin })
    expect(overridden.workspace.config.repositories.map((repo) => repo.github.owner)).toEqual([
      'acme',
      'acme',
    ])
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    makeRepo('agent-desk')
    makeRepo('nexuus-bot')
    const read = await initWorkspace({ root: dir, source, target, readOrigin })
    expect(read.workspace.config.repositories.map((repo) => repo.github.owner)).toEqual([
      'remote-owner',
      'remote-owner',
    ])
  })

  it('reports a missing workspace with a code and a fix', () => {
    let caught: unknown
    try {
      loadWorkspace(dir)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AtlasError)
    expect((caught as AtlasError).code).toBe(ATLAS_CODES.workspaceMissing)
    expect((caught as AtlasError).fix).toContain('atlas init')
  })

  it('reports invalid JSON and invalid content separately', () => {
    writeFileSync(join(dir, CONFIG_FILE), '{nope')
    expect(catchAtlasError(() => loadWorkspace(dir)).code).toBe(ATLAS_CODES.configInvalid)
    writeFileSync(join(dir, CONFIG_FILE), JSON.stringify({ schemaVersion: 1 }))
    expect(catchAtlasError(() => loadWorkspace(dir)).code).toBe(ATLAS_CODES.configInvalid)
  })

  it('refuses a hand-edited config that points both roles at one folder', () => {
    writeFileSync(
      join(dir, CONFIG_FILE),
      JSON.stringify({
        schemaVersion: 1,
        repositories: [
          {
            name: 'agent-desk',
            path: '../one',
            role: 'source',
            github: { owner: 'acme', name: 'agent-desk' },
          },
          {
            name: 'nexuus-bot',
            path: '../one',
            role: 'target',
            github: { owner: 'acme', name: 'nexuus-bot' },
          },
        ],
        adapters: { substrate: 'graphify' },
        runner: 'hermes',
      }),
    )
    const error = catchAtlasError(() => loadWorkspace(dir))
    expect(error.code).toBe(ATLAS_CODES.configInvalid)
    expect(error.message).toContain('same folder')
    expect(error.why).toBeDefined()
    expect(error.preserved).toBeDefined()
  })

  it('accepts a hand-edited config that renames a repository', () => {
    writeFileSync(
      join(dir, CONFIG_FILE),
      JSON.stringify({
        schemaVersion: 1,
        repositories: [
          {
            name: 'my-source',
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
        ],
        adapters: { substrate: 'graphify' },
        runner: 'hermes',
      }),
    )
    const workspace = loadWorkspace(dir)
    expect(workspace.config.repositories.map((item) => item.name)).toEqual([
      'my-source',
      'nexuus-bot',
    ])
  })

  it('initialises a renamed pair and records its settings', async () => {
    const source = makeRepo('old-folder')
    const target = makeRepo('new-folder')
    const { workspace } = await initWorkspace({
      root: dir,
      source,
      target,
      owner: 'acme',
      sourceName: 'legacy-app',
      targetName: 'shiny-app',
      substrate: 'graphify-ts',
    })
    expect(workspace.config.repositories).toEqual([
      {
        name: 'legacy-app',
        path: 'old-folder',
        role: 'source',
        github: { owner: 'acme', name: 'legacy-app' },
      },
      {
        name: 'shiny-app',
        path: 'new-folder',
        role: 'target',
        github: { owner: 'acme', name: 'shiny-app' },
      },
    ])
    expect(workspace.config.adapters).toEqual({ substrate: 'graphify-ts' })
    expect(repositoryByRole(workspace.config, 'source').name).toBe('legacy-app')
    expect(repositoryByRole(workspace.config, 'target').name).toBe('shiny-app')
    expect(loadWorkspace(dir).config).toEqual(workspace.config)
    expect(JSON.parse(readFileSync(join(dir, CONFIG_FILE), 'utf8'))).toMatchObject({
      repositories: [
        { name: 'legacy-app', role: 'source' },
        { name: 'shiny-app', role: 'target' },
      ],
    })
  })

  it('defaults repository names from the folder names when no names are given', async () => {
    const { workspace } = await initWorkspace({
      root: dir,
      source: makeRepo('old-folder'),
      target: makeRepo('new-folder'),
      owner: 'acme',
    })
    expect(workspace.config.repositories.map((item) => [item.role, item.name])).toEqual([
      ['source', 'old-folder'],
      ['target', 'new-folder'],
    ])
  })

  it('rejects an invalid repository name at init before writing anything', async () => {
    let caught: unknown
    try {
      await initWorkspace({
        root: dir,
        source: makeRepo('agent-desk'),
        target: makeRepo('nexuus-bot'),
        owner: 'acme',
        sourceName: 'bad:name',
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AtlasError)
    const atlasError = caught as AtlasError
    expect(atlasError.code).toBe(ATLAS_CODES.configInvalid)
    expect(atlasError.why).toContain('repositories.0.name')
    expect(existsSync(join(dir, CONFIG_FILE))).toBe(false)
    expect(existsSync(join(dir, REGISTRY_DIR))).toBe(false)
  })
})

describe('the tracked workspace config', () => {
  it('is a valid config with no machine-specific (absolute) paths', () => {
    const tracked = join(import.meta.dirname, '..', '..', '..', 'atlas.config.json')
    const parsed = workspaceConfigSchema.parse(JSON.parse(readFileSync(tracked, 'utf8')))
    for (const repository of parsed.repositories) {
      expect(isAbsolute(repository.path), repository.path).toBe(false)
      expect(repository.path).not.toMatch(/^[A-Za-z]:/)
      expect(repository.path).not.toContain('\\')
    }
  })
})

function catchAtlasError(fn: () => unknown): AtlasError {
  try {
    fn()
  } catch (error) {
    if (error instanceof AtlasError) return error
    throw error
  }
  throw new Error('expected an AtlasError')
}
