import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type {
  EffectiveValidationConfig,
  FileHash,
  GeneratedArtifactRecord,
} from '../../shared/contracts.ts'
import type { BehaviourCheckKind } from '../../shared/vocab.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { ExecutableNotFoundError, runCommand } from '../exec/exec.ts'
import { canonicalJson } from '../proof/digest.ts'
import type {
  AuthoritativeImplementationConfig,
  GeneratedArtifactConfig,
} from '../workspace/config.ts'
import { parseNulPaths } from './git-status.ts'

/** Escape one literal character for a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Translate one repository-relative glob into a regular expression source.
 * Supports `**` (any depth including none), `*` (one path segment), `?` (one
 * non-slash character) and simple `{a,b}` alternatives. Generic across
 * languages: the contract supplies the patterns.
 */
function globSource(pattern: string): string {
  let out = ''
  let index = 0
  while (index < pattern.length) {
    const character = pattern[index] as string
    if (character === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          out += '(?:.*/)?'
          index += 3
          continue
        }
        out += '.*'
        index += 2
        continue
      }
      out += '[^/]*'
      index += 1
      continue
    }
    if (character === '?') {
      out += '[^/]'
      index += 1
      continue
    }
    if (character === '{') {
      const close = pattern.indexOf('}', index + 1)
      if (close !== -1) {
        const alternatives = pattern
          .slice(index + 1, close)
          .split(',')
          .map((part) => globSource(part))
        out += `(?:${alternatives.join('|')})`
        index = close + 1
        continue
      }
    }
    out += escapeRegExp(character)
    index += 1
  }
  return out
}

/** Whether a repository-relative forward-slash path matches one glob pattern. */
export function matchesPathPattern(repoRelativePath: string, pattern: string): boolean {
  const normalisedPath = repoRelativePath.replace(/^\.\//, '')
  const normalisedPattern = pattern.replace(/^\.\//, '')
  return new RegExp(`^${globSource(normalisedPattern)}$`).test(normalisedPath)
}

/** Files matching any of the given patterns, sorted and unique. */
export function resolvePatternFiles(
  files: readonly string[],
  patterns: readonly string[],
): string[] {
  const matched = new Set<string>()
  for (const file of files) {
    if (patterns.some((pattern) => matchesPathPattern(file, pattern))) matched.add(file)
  }
  return [...matched].sort()
}

/** Whether a file is in the declared authoritative source selection. */
export function isAuthoritativeSource(
  contract: AuthoritativeImplementationConfig,
  repoRelativePath: string,
): boolean {
  const included = contract.sources.include.some((pattern) =>
    matchesPathPattern(repoRelativePath, pattern),
  )
  if (!included) return false
  return !(contract.sources.exclude ?? []).some((pattern) =>
    matchesPathPattern(repoRelativePath, pattern),
  )
}

/** Whether a file matches any declared generated artifact output pattern. */
export function isDeclaredGeneratedArtifact(
  contract: AuthoritativeImplementationConfig,
  repoRelativePath: string,
): boolean {
  return (contract.generatedArtifacts ?? []).some((declaration) =>
    declaration.artifacts.some((pattern) => matchesPathPattern(repoRelativePath, pattern)),
  )
}

export interface EffectiveConfigOptions {
  testCommand: readonly string[]
  checkKind: BehaviourCheckKind
  timeoutMs?: number | undefined
}

/** Normalised effective validation contract, the exact object a proof binds. */
export function buildEffectiveValidationConfig(
  contract: AuthoritativeImplementationConfig,
  options: EffectiveConfigOptions,
): EffectiveValidationConfig {
  const validationCommands: EffectiveValidationConfig['validationCommands'] =
    contract.validationCommands.map((command, index) => {
      const timeoutMs = command.timeoutMs
      return {
        id: command.id ?? `validation-${index + 1}`,
        argv: [...command.argv],
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      }
    })
  const generatedArtifacts: EffectiveValidationConfig['generatedArtifacts'] = (
    contract.generatedArtifacts ?? []
  ).map((artifact, index) => ({
    id: artifact.id ?? `artifact-${index + 1}`,
    sources: [...artifact.sources],
    artifacts: [...artifact.artifacts],
    reproduce: [...artifact.reproduce],
  }))
  const timeoutMs = options.timeoutMs
  const tests: EffectiveValidationConfig['tests'] = {
    command: [...options.testCommand],
    checkKind: options.checkKind,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }
  return {
    sources: {
      include: [...contract.sources.include],
      exclude: [...(contract.sources.exclude ?? [])],
    },
    validationCommands,
    generatedArtifacts,
    tests,
  }
}

/** SHA-256 over the canonical JSON of the effective validation configuration. */
export function validationConfigDigest(config: EffectiveValidationConfig): string {
  return createHash('sha256').update(canonicalJson(config), 'utf8').digest('hex')
}

/** Stable effective ids for every validation command. */
export function effectiveValidationCommands(
  contract: AuthoritativeImplementationConfig,
): EffectiveValidationConfig['validationCommands'] {
  return buildEffectiveValidationConfig(contract, {
    testCommand: ['(unused)'],
    checkKind: 'unit',
  }).validationCommands
}

/** Stable effective declarations for every generated artifact mapping. */
export function effectiveGeneratedArtifacts(
  contract: AuthoritativeImplementationConfig,
): EffectiveValidationConfig['generatedArtifacts'] {
  return buildEffectiveValidationConfig(contract, {
    testCommand: ['(unused)'],
    checkKind: 'unit',
  }).generatedArtifacts
}

/** A path is a test path when any segment or file name matches the documented heuristic. */
export function isTestPath(repoRelativePath: string): boolean {
  const parts = repoRelativePath.split('/').filter((part) => part !== '' && part !== '.')
  if (
    parts.some(
      (part) =>
        part === 'test' ||
        part === 'tests' ||
        part === '__tests__' ||
        part === 'spec' ||
        part === 'e2e' ||
        part === '__mocks__',
    )
  ) {
    return true
  }
  const base = parts[parts.length - 1] ?? ''
  if (base.includes('.test.') || base.includes('.spec.')) return true
  if (base.startsWith('test_') && base.endsWith('.py')) return true
  if (base.endsWith('_test.go')) return true
  return false
}

/** File name without its last extension. */
function stemOf(repoRelativePath: string): string {
  const base = repoRelativePath.split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(0, dot) : base
}

/** List tracked and untracked non-ignored files in a worktree through git. */
export function listWorktreeFiles(worktreePath: string): string[] {
  const result = spawnSync(
    'git',
    ['-c', 'core.quotePath=false', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: worktreePath, encoding: 'utf8' },
  )
  if (result.error !== undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationUnavailable,
      message: 'The authoritative implementation files could not be listed',
      why: result.error.message,
      fix: 'Check the porting worktree git state, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  if (result.status !== 0) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationUnavailable,
      message: 'The authoritative implementation files could not be listed',
      why: `git ls-files exited ${result.status}: ${(result.stderr ?? '').trim()}`,
      fix: 'Check the porting worktree git state, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  const listing = new Set(parseNulPaths(result.stdout ?? ''))
  return [...listing].filter((file) => existsSync(join(worktreePath, file))).sort()
}

export interface RuntimeDuplicate {
  source: string
  duplicate: string
}

/**
 * Same-stem files that are neither declared authoritative sources nor
 * declared generated artifacts. A hand-maintained runtime twin of an
 * authoritative source is refused coded; the detection is driven only by
 * the configured patterns and file names, never a language extension list.
 */
export function findUndeclaredRuntimeDuplicates(
  files: readonly string[],
  contract: AuthoritativeImplementationConfig,
): RuntimeDuplicate[] {
  const authoritative = files.filter((file) => isAuthoritativeSource(contract, file))
  const declared = new Set(files.filter((file) => isDeclaredGeneratedArtifact(contract, file)))
  const exempt = new Set([...authoritative, ...declared])
  const sourcesByStem = new Map<string, string[]>()
  for (const source of authoritative) {
    const stem = stemOf(source)
    const list = sourcesByStem.get(stem) ?? []
    list.push(source)
    sourcesByStem.set(stem, list)
  }
  const duplicates: RuntimeDuplicate[] = []
  for (const file of files) {
    if (exempt.has(file) || isTestPath(file)) continue
    const sources = sourcesByStem.get(stemOf(file))
    if (sources === undefined || sources.length === 0) continue
    duplicates.push({ source: sources[0] as string, duplicate: file })
  }
  return duplicates.sort((a, b) => a.duplicate.localeCompare(b.duplicate))
}

/** SHA-256 of one file's bytes. */
export function fileSha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export interface AuthoritativeSourceManifest {
  files: FileHash[]
  digest: string
  count: number
}

/**
 * Resolve and hash the authoritative implementation files. The digest binds
 * the proof to the exact contents selected by the contract; an empty
 * selection refuses coded as a configuration mismatch.
 */
export function authoritativeSourceManifest(
  worktreePath: string,
  files: readonly string[],
  contract: AuthoritativeImplementationConfig,
): AuthoritativeSourceManifest {
  const selected = files.filter((file) => isAuthoritativeSource(contract, file))
  if (selected.length === 0) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationConfigMismatch,
      message: 'The authoritative implementation source selection matched no files',
      why: `include patterns ${contract.sources.include.join(', ')} matched none of the files in the porting worktree`,
      fix: 'Correct porting.authoritativeImplementation.sources in atlas.config.json so it selects the target implementation files, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  const hashes: FileHash[] = []
  for (const file of selected) {
    const absolute = join(worktreePath, file)
    let info: ReturnType<typeof statSync>
    try {
      info = statSync(absolute)
    } catch (error) {
      throw new AtlasError({
        code: ATLAS_CODES.provingValidationConfigMismatch,
        message: `The selected authoritative source ${file} could not be read`,
        why: error instanceof Error ? error.message : String(error),
        fix: 'Check the porting worktree and the source selection patterns, then retry',
        preserved: 'nothing was changed: no proof was recorded and no test ran',
      })
    }
    if (!info.isFile()) continue
    hashes.push({ path: file, sha256: fileSha256(absolute) })
  }
  if (hashes.length === 0) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationConfigMismatch,
      message: 'The authoritative implementation source selection matched no files',
      why: `include patterns ${contract.sources.include.join(', ')} matched only non-file paths`,
      fix: 'Correct porting.authoritativeImplementation.sources in atlas.config.json, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  hashes.sort((a, b) => a.path.localeCompare(b.path))
  return {
    files: hashes,
    digest: createHash('sha256').update(canonicalJson(hashes), 'utf8').digest('hex'),
    count: hashes.length,
  }
}

function walkRelativeFiles(root: string, relative = ''): string[] {
  const out: string[] = []
  const dir = relative === '' ? root : join(root, relative)
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = relative === '' ? entry.name : `${relative}/${entry.name}`
    if (entry.isDirectory()) {
      out.push(...walkRelativeFiles(root, child))
    } else if (entry.isFile()) {
      out.push(child)
    }
  }
  return out
}

function artifactFilesWithHashes(
  root: string,
  files: readonly string[],
  declaration: GeneratedArtifactConfig,
): FileHash[] {
  const matched = resolvePatternFiles(files, declaration.artifacts)
  return matched.map((file) => ({ path: file, sha256: fileSha256(join(root, file)) }))
}

function sameFileHashes(left: readonly FileHash[], right: readonly FileHash[]): boolean {
  if (left.length !== right.length) return false
  return left.every(
    (entry, index) => entry.path === right[index]?.path && entry.sha256 === right[index]?.sha256,
  )
}

export interface VerifyGeneratedArtifactsInput {
  worktreePath: string
  files: readonly string[]
  contract: AuthoritativeImplementationConfig
  env: NodeJS.ProcessEnv
  timeoutMs?: number | undefined
  signal?: AbortSignal | undefined
}

/**
 * Verify every declared generated artifact mapping is reproducible and
 * current: copy the worktree to a throwaway directory, delete the declared
 * artifacts there, run the declaration's reproduce argv, and require the
 * regenerated artifact set and hashes to equal the worktree's. Stale or
 * unreproducible artifacts refuse coded; the porting worktree is never
 * mutated.
 */
export async function verifyGeneratedArtifacts(
  input: VerifyGeneratedArtifactsInput,
): Promise<GeneratedArtifactRecord[]> {
  const declarations = effectiveGeneratedArtifacts(input.contract)
  const records: GeneratedArtifactRecord[] = []
  for (const declaration of declarations) {
    const sourceFiles = resolvePatternFiles(input.files, declaration.sources)
    if (sourceFiles.length === 0) {
      throw new AtlasError({
        code: ATLAS_CODES.provingValidationConfigMismatch,
        message: `Generated artifact declaration ${declaration.id} matches no source files`,
        why: `source patterns ${declaration.sources.join(', ')} matched none of the files in the porting worktree`,
        fix: 'Correct porting.authoritativeImplementation.generatedArtifacts in atlas.config.json, then retry',
        preserved: 'nothing was changed: no proof was recorded and no test ran',
      })
    }
    const artifactFiles = resolvePatternFiles(input.files, declaration.artifacts)
    if (artifactFiles.length === 0) {
      throw new AtlasError({
        code: ATLAS_CODES.provingValidationConfigMismatch,
        message: `Generated artifact declaration ${declaration.id} matches no artifact files`,
        why: `artifact patterns ${declaration.artifacts.join(', ')} matched none of the files in the porting worktree`,
        fix: 'Correct porting.authoritativeImplementation.generatedArtifacts in atlas.config.json, then retry',
        preserved: 'nothing was changed: no proof was recorded and no test ran',
      })
    }
    const worktreeArtifacts = artifactFilesWithHashes(input.worktreePath, input.files, declaration)
    const sourceHashes: FileHash[] = sourceFiles.map((file) => ({
      path: file,
      sha256: fileSha256(join(input.worktreePath, file)),
    }))

    const tempRoot = mkdtempSync(join(tmpdir(), 'atlas-reproduce-'))
    const copyRoot = join(tempRoot, 'worktree')
    try {
      mkdirSync(copyRoot, { recursive: true })
      cpSync(input.worktreePath, copyRoot, {
        recursive: true,
        filter: (source) => basename(source) !== '.git',
      })
      for (const artifact of artifactFiles) {
        rmSync(join(copyRoot, artifact), { force: true })
      }
      let code: number
      let stdout = ''
      let stderr = ''
      try {
        const ran = await runCommand(
          declaration.reproduce[0] as string,
          declaration.reproduce.slice(1),
          {
            cwd: copyRoot,
            env: input.env,
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          },
        )
        code = ran.code
        stdout = ran.stdout
        stderr = ran.stderr
      } catch (error) {
        if (error instanceof ExecutableNotFoundError) {
          throw new AtlasError({
            code: ATLAS_CODES.provingGeneratedArtifactInvalid,
            message: `The reproduce command for generated artifact declaration ${declaration.id} could not find ${declaration.reproduce[0]}`,
            why: error.message,
            fix: 'Install the named tool, or correct the generatedArtifacts reproduce argv, then retry',
            preserved: 'nothing was changed: no proof was recorded and no test ran',
          })
        }
        if (error instanceof AtlasError && error.code === ATLAS_CODES.runCancelled) throw error
        throw new AtlasError({
          code: ATLAS_CODES.provingGeneratedArtifactInvalid,
          message: `The reproduce command for generated artifact declaration ${declaration.id} could not run`,
          why: error instanceof Error ? error.message : String(error),
          fix: 'Correct the generatedArtifacts reproduce argv, then retry',
          preserved: 'nothing was changed: no proof was recorded and no test ran',
        })
      }
      if (code !== 0) {
        const detail = [stdout.trim(), stderr.trim()].filter((part) => part !== '').join(' | ')
        throw new AtlasError({
          code: ATLAS_CODES.provingGeneratedArtifactInvalid,
          message: `The reproduce command for generated artifact declaration ${declaration.id} exited ${code}`,
          why: detail === '' ? 'the reproduce command exited non-zero with no output' : detail,
          fix: 'Fix the reproduce command or the authoritative sources, then retry',
          preserved: 'nothing was changed: no proof was recorded and no test ran',
        })
      }
      const tempFiles = walkRelativeFiles(copyRoot)
      const regenerated = artifactFilesWithHashes(copyRoot, tempFiles, declaration)
      if (!sameFileHashes(worktreeArtifacts, regenerated)) {
        const before = new Map(worktreeArtifacts.map((entry) => [entry.path, entry.sha256]))
        const after = new Map(regenerated.map((entry) => [entry.path, entry.sha256]))
        const changed = [...new Set([...before.keys(), ...after.keys()])]
          .sort()
          .filter((path) => before.get(path) !== after.get(path))
        throw new AtlasError({
          code: ATLAS_CODES.provingGeneratedArtifactStale,
          message: `Generated artifacts declared by ${declaration.id} are stale relative to their authoritative sources`,
          why: `reproducing from ${sourceFiles.join(', ')} changed ${changed.join(', ')}`,
          fix: 'Regenerate the declared artifacts from the authoritative sources with the declaration reproduce command, then retry',
          preserved: 'nothing was changed: no proof was recorded and no test ran',
        })
      }
      records.push({
        id: declaration.id,
        sources: sourceHashes,
        artifacts: worktreeArtifacts,
        reproduce: [...declaration.reproduce],
        state: 'reproduced',
      })
    } finally {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  }
  return records
}
