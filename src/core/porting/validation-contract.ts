import { createHash, hash as hashBytes } from 'node:crypto'
import {
  cpSync,
  type Dirent,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { readFile as readFileAsync } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import {
  type EffectiveValidationConfig,
  type FileHash,
  type GeneratedArtifactRecord,
  MAX_TIMEOUT_MS,
} from '../../shared/contracts.ts'
import type { BehaviourCheckKind } from '../../shared/vocab.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { ExecutableNotFoundError, runCommand } from '../exec/exec.ts'
import { canonicalJson } from '../proof/digest.ts'
import type {
  AuthoritativeImplementationConfig,
  GeneratedArtifactConfig,
} from '../workspace/config.ts'

const NOTHING_CHANGED = 'nothing was changed: no proof was recorded and no test ran'
export const MAX_WORKTREE_FILES = 200_000
export const MAX_WORKTREE_DEPTH = 64
/** Per-file hashing bound; larger matched files refuse instead of being read whole. */
export const MAX_FILE_BYTES = 64 * 1024 * 1024
/** Default timeout for validation and generated-artifact reproduce commands. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000
/** Only git metadata is skipped during enumeration; dependency trees are scanned. */
const SKIPPED_ENTRY_NAMES = new Set(['.git'])

/** Escape one literal character for a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Translate one repository-relative glob into a regular expression source.
 * Supports `**` (any depth including none), `*` (one path segment), `?` (one
 * non-slash character), simple `{a,b}` alternatives and extglob groups
 * `@(a|b)`, `+(a|b)`, `?(a|b)`, `*(a|b)` and `!(a|b)`. Generic across
 * languages: the contract supplies the patterns.
 */
function globSource(pattern: string): string {
  let out = ''
  let index = 0
  while (index < pattern.length) {
    const character = pattern[index] as string
    if (
      (character === '@' ||
        character === '+' ||
        character === '?' ||
        character === '*' ||
        character === '!') &&
      pattern[index + 1] === '('
    ) {
      let depth = 0
      let close = -1
      for (let scan = index + 1; scan < pattern.length; scan += 1) {
        if (pattern[scan] === '(') depth += 1
        else if (pattern[scan] === ')') {
          depth -= 1
          if (depth === 0) {
            close = scan
            break
          }
        }
      }
      if (close !== -1) {
        const inner = pattern.slice(index + 2, close)
        const alternatives: string[] = []
        let current = ''
        let innerDepth = 0
        for (const innerCharacter of inner) {
          if (innerCharacter === '(') innerDepth += 1
          else if (innerCharacter === ')') innerDepth -= 1
          if (innerCharacter === '|' && innerDepth === 0) {
            alternatives.push(current)
            current = ''
          } else {
            current += innerCharacter
          }
        }
        alternatives.push(current)
        const body = alternatives.map((part) => globSource(part)).join('|')
        if (character === '@') out += `(?:${body})`
        else if (character === '+') out += `(?:${body})+`
        else if (character === '?') out += `(?:${body})?`
        else if (character === '*') out += `(?:${body})*`
        else out += `(?:(?!(?:${body})(?:/|$))[^/]*)`
        index = close + 1
        continue
      }
    }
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

/** Whether a file matches any generated artifact declaration source pattern. */
function isGeneratedArtifactSource(
  contract: AuthoritativeImplementationConfig,
  repoRelativePath: string,
): boolean {
  return (contract.generatedArtifacts ?? []).some((declaration) =>
    declaration.sources.some((pattern) => matchesPathPattern(repoRelativePath, pattern)),
  )
}

/** Refuse a timeout outside the positive Node timer bound. */
export function assertTimeoutBound(value: number | undefined, label: string): void {
  if (value === undefined) return
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationConfigMismatch,
      message: `${label} timeout is outside the allowed bound`,
      why: `got ${value}; timeouts must be positive whole numbers no greater than ${MAX_TIMEOUT_MS}`,
      fix: `Set ${label} timeoutMs to a positive whole number no greater than ${MAX_TIMEOUT_MS}, then retry`,
      preserved: NOTHING_CHANGED,
    })
  }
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
      assertTimeoutBound(timeoutMs, `validationCommands[${index}]`)
      return {
        id: command.id ?? `validation-${index + 1}`,
        argv: [...command.argv],
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      }
    })
  const generatedArtifacts: EffectiveValidationConfig['generatedArtifacts'] = (
    contract.generatedArtifacts ?? []
  ).map((artifact, index) => {
    const timeoutMs = artifact.timeoutMs
    assertTimeoutBound(timeoutMs, `generatedArtifacts[${index}]`)
    return {
      id: artifact.id ?? `artifact-${index + 1}`,
      sources: [...artifact.sources],
      artifacts: [...artifact.artifacts],
      reproduce: [...artifact.reproduce],
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }
  })
  const timeoutMs = options.timeoutMs
  assertTimeoutBound(timeoutMs, 'tests')
  const tests: EffectiveValidationConfig['tests'] = {
    command: [...options.testCommand],
    checkKind: options.checkKind,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }
  const runtimeTwins =
    contract.runtimeTwins === undefined
      ? {}
      : {
          runtimeTwins: {
            patterns: [...contract.runtimeTwins.patterns],
            allow: [...(contract.runtimeTwins.allow ?? [])],
          },
        }
  const compatibility =
    contract.compatibility === undefined
      ? {}
      : {
          compatibility: {
            ...(contract.compatibility.requiredPublicApi === undefined
              ? {}
              : {
                  requiredPublicApi: contract.compatibility.requiredPublicApi.map((entry) => ({
                    ...(entry.path === undefined ? {} : { path: entry.path }),
                    ...(entry.name === undefined ? {} : { name: entry.name }),
                    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
                  })),
                }),
          },
        }
  return {
    sources: {
      include: [...contract.sources.include],
      exclude: [...(contract.sources.exclude ?? [])],
    },
    validationCommands,
    generatedArtifacts,
    ...runtimeTwins,
    ...compatibility,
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

function worktreeRootReal(worktreePath: string): string {
  try {
    return realpathSync.native(worktreePath)
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationUnavailable,
      message: 'The porting worktree could not be resolved',
      why: error instanceof Error ? error.message : String(error),
      fix: 'Check the porting worktree exists, then retry',
      preserved: NOTHING_CHANGED,
    })
  }
}

function pathInside(rootReal: string, candidateReal: string): boolean {
  const left = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal
  const right = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal
  const rel = relative(left, right)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

/**
 * Resolve one repository-relative path and require its real path to stay
 * inside the worktree. A symlink or junction escaping the worktree refuses
 * coded, and so does a dangling or unreadable matched path.
 */
export function assertWorktreeContained(worktreePath: string, repoRelativePath: string): string {
  const rootReal = worktreeRootReal(worktreePath)
  const candidate = join(worktreePath, repoRelativePath)
  let candidateReal: string
  try {
    candidateReal = realpathSync.native(candidate)
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationConfigMismatch,
      message: `Path ${repoRelativePath} could not be resolved inside the porting worktree`,
      why: error instanceof Error ? error.message : String(error),
      fix: 'Check the selected authoritative sources and generated artifact declarations, then retry',
      preserved: NOTHING_CHANGED,
    })
  }
  if (!pathInside(rootReal, candidateReal)) {
    throw new AtlasError({
      code: ATLAS_CODES.provingSymlinkEscape,
      message: `Path ${repoRelativePath} resolves outside the porting worktree`,
      why: `${candidateReal} is not inside ${rootReal}, so a symbolic link or junction would escape the tested revision`,
      fix: 'Replace the escaping link with a real file inside the worktree or exclude it from the contract, then retry',
      preserved: NOTHING_CHANGED,
    })
  }
  return candidateReal
}

function assertFileSizeBound(path: string): void {
  const info = statSync(path)
  if (info.size > MAX_FILE_BYTES) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationUnavailable,
      message: `File ${path} exceeds the ${MAX_FILE_BYTES} byte hashing bound`,
      why: `the file is ${info.size} bytes; proving hashes worktree files within a bounded memory budget`,
      fix: 'Move large generated or binary assets out of the scanned worktree contract, then retry',
      preserved: NOTHING_CHANGED,
    })
  }
}

/** SHA-256 of one file's bytes, refusing files above the documented bound. */
export function fileSha256(path: string): string {
  assertFileSizeBound(path)
  return hashBytes('sha256', readFileSync(path), 'hex')
}

function safeFileSha256(worktreePath: string, repoRelativePath: string): string {
  const real = assertWorktreeContained(worktreePath, repoRelativePath)
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(real)
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationConfigMismatch,
      message: `Matched file ${repoRelativePath} could not be read`,
      why: error instanceof Error ? error.message : String(error),
      fix: 'Check the selected authoritative sources and generated artifact declarations, then retry',
      preserved: NOTHING_CHANGED,
    })
  }
  if (!info.isFile()) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationConfigMismatch,
      message: `Matched path ${repoRelativePath} is not a regular file`,
      why: 'authoritative sources and generated artifacts must be files, not directories',
      fix: 'Tighten the contract patterns to files, then retry',
      preserved: NOTHING_CHANGED,
    })
  }
  return fileSha256(real)
}

/**
 * Enumerate every file in the worktree, including ignored, test and
 * dependency directories, so undeclared runtime duplicates, ignored
 * generated artifacts and node_modules content are visible to the contract.
 * Only `.git` metadata is skipped, after checking any skipped link for
 * containment; contract patterns cannot select `.git`. Symbolic links and
 * junctions are resolved against the worktree real path: escaping links
 * refuse `ATLAS_PROVING_SYMLINK_ESCAPE`, and directory links refuse
 * `ATLAS_PROVING_SYMLINK_UNSUPPORTED` rather than being silently omitted.
 * Enumeration is bounded by file count and depth.
 */
export function listWorktreeFiles(worktreePath: string): string[] {
  const rootReal = worktreeRootReal(worktreePath)
  const files: string[] = []
  let visited = 0
  const addFile = (rel: string): void => {
    files.push(rel)
    visited += 1
    if (visited > MAX_WORKTREE_FILES) {
      throw new AtlasError({
        code: ATLAS_CODES.provingValidationUnavailable,
        message: 'The porting worktree has too many files to enumerate safely',
        why: `file count exceeded ${MAX_WORKTREE_FILES}`,
        fix: 'Reduce the worktree content or narrow the target repository, then retry',
        preserved: NOTHING_CHANGED,
      })
    }
  }
  const walk = (dir: string, relativeDir: string, depth: number): void => {
    if (depth > MAX_WORKTREE_DEPTH) {
      throw new AtlasError({
        code: ATLAS_CODES.provingValidationUnavailable,
        message: 'The porting worktree is nested too deeply to enumerate safely',
        why: `directory depth exceeded ${MAX_WORKTREE_DEPTH}`,
        fix: 'Move the target implementation closer to the repository root, then retry',
        preserved: NOTHING_CHANGED,
      })
    }
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      throw new AtlasError({
        code: ATLAS_CODES.provingValidationUnavailable,
        message: 'The porting worktree files could not be listed',
        why: error instanceof Error ? error.message : String(error),
        fix: 'Check the porting worktree permissions, then retry',
        preserved: NOTHING_CHANGED,
      })
    }
    for (const entry of entries) {
      const rel = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
      const full = join(dir, entry.name)
      let isLink = entry.isSymbolicLink()
      if (
        !isLink &&
        (entry.isDirectory() || entry.name === '.git') &&
        (process.platform === 'win32' || entry.name === '.git')
      ) {
        try {
          isLink = lstatSync(full).isSymbolicLink()
        } catch (error) {
          throw new AtlasError({
            code: ATLAS_CODES.provingValidationUnavailable,
            message: `Worktree entry ${rel} could not be inspected`,
            why: error instanceof Error ? error.message : String(error),
            fix: 'Check the porting worktree permissions, then retry',
            preserved: NOTHING_CHANGED,
          })
        }
      }
      if (isLink) {
        let targetReal: string
        try {
          targetReal = realpathSync.native(full)
        } catch (error) {
          throw new AtlasError({
            code: ATLAS_CODES.provingSymlinkEscape,
            message: `Symbolic link ${rel} in the porting worktree cannot be resolved`,
            why: error instanceof Error ? error.message : String(error),
            fix: 'Replace or remove the dangling symbolic link, then retry',
            preserved: NOTHING_CHANGED,
          })
        }
        if (!pathInside(rootReal, targetReal)) {
          throw new AtlasError({
            code: ATLAS_CODES.provingSymlinkEscape,
            message: `Symbolic link ${rel} resolves outside the porting worktree`,
            why: `${targetReal} is not inside ${rootReal}`,
            fix: 'Replace the escaping link with a real file inside the worktree, then retry',
            preserved: NOTHING_CHANGED,
          })
        }
        let targetInfo: ReturnType<typeof statSync>
        try {
          targetInfo = statSync(full)
        } catch {
          continue
        }
        if (targetInfo.isDirectory()) {
          throw new AtlasError({
            code: ATLAS_CODES.provingSymlinkUnsupported,
            message: `Directory symbolic link ${rel} is not traversed`,
            why: 'internal directory links are refused explicitly instead of being silently omitted from authenticity checks',
            fix: 'Replace the linked directory with a real directory or remove the link, then retry',
            preserved: NOTHING_CHANGED,
          })
        }
        if (targetInfo.isFile() && entry.name !== '.git') addFile(rel)
        continue
      }
      if (SKIPPED_ENTRY_NAMES.has(entry.name)) continue
      if (entry.isDirectory()) {
        walk(full, rel, depth + 1)
        continue
      }
      if (entry.isFile()) {
        addFile(rel)
      } else {
        let info: ReturnType<typeof lstatSync>
        try {
          info = lstatSync(full)
        } catch (error) {
          throw new AtlasError({
            code: ATLAS_CODES.provingValidationUnavailable,
            message: `Worktree entry ${rel} could not be inspected`,
            why: error instanceof Error ? error.message : String(error),
            fix: 'Check the porting worktree permissions, then retry',
            preserved: NOTHING_CHANGED,
          })
        }
        if (info.isFile()) addFile(rel)
      }
    }
  }
  walk(worktreePath, '', 0)
  return files.sort()
}

export interface RuntimeDuplicate {
  source: string
  duplicate: string
}

function extensionOf(repoRelativePath: string): string {
  const base = repoRelativePath.split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot) : ''
}

/** Non-code assets never treated as runtime twins by extensionless fallbacks. */
const DEFAULT_NON_RUNTIME_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.html',
  '.css',
  '.svg',
  '.json',
  '.yaml',
  '.yml',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.pdf',
  '.lock',
])

function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf('{')
  if (open === -1) return [pattern]
  let depth = 0
  let close = -1
  for (let index = open; index < pattern.length; index += 1) {
    const character = pattern[index]
    if (character === '{') depth += 1
    else if (character === '}') {
      depth -= 1
      if (depth === 0) {
        close = index
        break
      }
    }
  }
  if (close === -1) return [pattern]
  const inner = pattern.slice(open + 1, close)
  const parts: string[] = []
  let current = ''
  let innerDepth = 0
  for (const character of inner) {
    if (character === '{') innerDepth += 1
    else if (character === '}') innerDepth -= 1
    if (character === ',' && innerDepth === 0) {
      parts.push(current)
      current = ''
    } else {
      current += character
    }
  }
  parts.push(current)
  if (parts.length < 2) return [pattern]
  return parts.flatMap((part) =>
    expandBraces(`${pattern.slice(0, open)}${part}${pattern.slice(close + 1)}`),
  )
}

interface ArtifactExtensionInfo {
  extensions: Set<string>
  anyExtension: boolean
}

/**
 * Derive compatible artifact extensions from declared artifact patterns,
 * handling brace alternatives, extglob groups and literal suffixes such as
 * `*.{js,cjs}`, `*.@(js|cjs)` and `*.js`. A pattern with no extension token
 * marks anyExtension: all same-stem files are candidates except documented
 * non-runtime assets and configured allow patterns.
 */
function artifactExtensionInfo(contract: AuthoritativeImplementationConfig): ArtifactExtensionInfo {
  const extensions = new Set<string>()
  let anyExtension = false
  for (const declaration of contract.generatedArtifacts ?? []) {
    for (const pattern of declaration.artifacts) {
      for (const variant of expandBraces(pattern)) {
        const segment = variant.split('/').pop() ?? variant
        let found = false
        for (const match of segment.matchAll(/\.(?:@|\+|\?|\*|!)?\(([^()]*)\)/g)) {
          found = true
          for (const alternative of (match[1] as string).split('|')) {
            const token = alternative.trim().replace(/^\./, '').toLowerCase()
            if (/^[a-z0-9_-]+$/i.test(token)) {
              extensions.add(`.${token}`)
            } else if (token.includes('*')) {
              anyExtension = true
            }
          }
        }
        for (const match of segment.matchAll(/\.([A-Za-z0-9_-]+)(?=$|[^A-Za-z0-9_-])/g)) {
          found = true
          extensions.add(`.${(match[1] as string).toLowerCase()}`)
        }
        if (!found) anyExtension = true
      }
    }
  }
  return { extensions, anyExtension }
}

/**
 * Whether one file is a configured candidate runtime file: selected by
 * explicit runtimeTwins.patterns (minus allow exemptions), or when that
 * field is absent, carrying an extension compatible with declared generated
 * artifact patterns (never the documented non-runtime assets). Shared by
 * duplicate authenticity checks and normalized leanness classification.
 */
export function isRuntimeTwinCandidate(
  repoRelativePath: string,
  contract: AuthoritativeImplementationConfig,
): boolean {
  if (contract.runtimeTwins !== undefined) {
    const matched = contract.runtimeTwins.patterns.some((pattern) =>
      matchesPathPattern(repoRelativePath, pattern),
    )
    if (!matched) return false
    return !(contract.runtimeTwins.allow ?? []).some((pattern) =>
      matchesPathPattern(repoRelativePath, pattern),
    )
  }
  const compatible = artifactExtensionInfo(contract)
  const extension = extensionOf(repoRelativePath).toLowerCase()
  if (extension === '') return false
  if (compatible.extensions.has(extension)) return true
  if (!compatible.anyExtension) return false
  return !DEFAULT_NON_RUNTIME_EXTENSIONS.has(extension)
}

/**
 * Same-stem files that are neither declared authoritative sources nor
 * declared generated artifacts. Candidate runtime files come from explicit
 * `runtimeTwins.patterns` (with optional `allow` exemptions), or when that
 * field is absent from extensions named by generated artifact declarations.
 * A contract with neither runtimeTwins nor generatedArtifacts refuses coded
 * instead of silently disabling duplicate detection. Ignored, dependency and
 * test directories are included in the scan. The detection is driven only by
 * configured patterns and file names, never a language extension list.
 */
export function findUndeclaredRuntimeDuplicates(
  files: readonly string[],
  contract: AuthoritativeImplementationConfig,
): RuntimeDuplicate[] {
  if (contract.runtimeTwins === undefined && (contract.generatedArtifacts ?? []).length === 0) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationConfigMismatch,
      message: 'Runtime duplicate detection is not configured',
      why: 'neither runtimeTwins.patterns nor a generatedArtifacts declaration is present, so undeclared runtime twins cannot be detected',
      fix: 'Declare runtimeTwins.patterns (with allow exemptions if needed) or at least one generatedArtifacts declaration, then retry',
      preserved: NOTHING_CHANGED,
    })
  }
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
    if (exempt.has(file) || !isRuntimeTwinCandidate(file, contract)) continue
    const sources = sourcesByStem.get(stemOf(file))
    if (sources === undefined || sources.length === 0) continue
    duplicates.push({ source: sources[0] as string, duplicate: file })
  }
  return duplicates.sort((a, b) => a.duplicate.localeCompare(b.duplicate))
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
      preserved: NOTHING_CHANGED,
    })
  }
  const hashes: FileHash[] = selected.map((file) => ({
    path: file,
    sha256: safeFileSha256(worktreePath, file),
  }))
  hashes.sort((a, b) => a.path.localeCompare(b.path))
  return {
    files: hashes,
    digest: createHash('sha256').update(canonicalJson(hashes), 'utf8').digest('hex'),
    count: hashes.length,
  }
}

/** Build the authoritative source manifest from already-computed content hashes. */
export function authoritativeSourceManifestFromHashes(
  hashes: readonly FileHash[],
  contract: AuthoritativeImplementationConfig,
): AuthoritativeSourceManifest {
  const selected = hashes
    .filter((entry) => isAuthoritativeSource(contract, entry.path))
    .map((entry) => ({ path: entry.path, sha256: entry.sha256 }))
    .sort((a, b) => a.path.localeCompare(b.path))
  if (selected.length === 0) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationConfigMismatch,
      message: 'The authoritative implementation source selection matched no files',
      why: `include patterns ${contract.sources.include.join(', ')} matched none of the files in the porting worktree`,
      fix: 'Correct porting.authoritativeImplementation.sources in atlas.config.json so it selects the target implementation files, then retry',
      preserved: NOTHING_CHANGED,
    })
  }
  return {
    files: selected,
    digest: createHash('sha256').update(canonicalJson(selected), 'utf8').digest('hex'),
    count: selected.length,
  }
}

/**
 * Content hashes for every file in the worktree listing. Used before and
 * after validation and tests so content-only rewrites (tracked, untracked,
 * ignored or generated) are refused even when git status is unchanged.
 * Snapshots after validation and tests re-read and hash every file without
 * metadata caching, so same-size rewrites cannot be masked. The initial
 * snapshot may reuse content hashes already computed from the same bytes by
 * computeTreeHash for untracked files.
 */
export function worktreeFileHashes(
  worktreePath: string,
  files: readonly string[],
  knownHashes?: ReadonlyMap<string, string>,
): FileHash[] {
  const hashes = files.map((file) => {
    const known = knownHashes?.get(file)
    const sha256 = known ?? fileSha256(join(worktreePath, file))
    return { path: file, sha256 }
  })
  return hashes.sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * Same content hashing as worktreeFileHashes, reading files in bounded
 * parallel batches for speed on large worktrees. No metadata cache is used:
 * every file without a known content hash is re-read from disk.
 */
export async function worktreeFileHashesAsync(
  worktreePath: string,
  files: readonly string[],
  knownHashes?: ReadonlyMap<string, string>,
): Promise<FileHash[]> {
  const hashes = new Array<FileHash>(files.length)
  const batchSize = 64
  for (let start = 0; start < files.length; start += batchSize) {
    const batch = files.slice(start, start + batchSize)
    await Promise.all(
      batch.map(async (file, offset) => {
        const known = knownHashes?.get(file)
        let sha256 = known
        if (sha256 === undefined) {
          const full = join(worktreePath, file)
          assertFileSizeBound(full)
          sha256 = hashBytes('sha256', await readFileAsync(full), 'hex')
        }
        hashes[start + offset] = { path: file, sha256 }
      }),
    )
  }
  return hashes.sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * Content hashes for every file relevant to the contract's authenticity
 * checks: authoritative sources, declared generated artifact files and
 * generated artifact source patterns.
 */
export function contractRelevantFileHashes(
  worktreePath: string,
  files: readonly string[],
  contract: AuthoritativeImplementationConfig,
): FileHash[] {
  const relevant = files.filter(
    (file) =>
      isAuthoritativeSource(contract, file) ||
      isDeclaredGeneratedArtifact(contract, file) ||
      isGeneratedArtifactSource(contract, file),
  )
  return worktreeFileHashes(worktreePath, relevant)
}

function walkRelativeFiles(root: string, relativeDir = ''): string[] {
  const out: string[] = []
  const dir = relativeDir === '' ? root : join(root, relativeDir)
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIPPED_ENTRY_NAMES.has(entry.name)) continue
    const child = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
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
  return matched.map((file) => ({ path: file, sha256: safeFileSha256(root, file) }))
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
 * mutated. Reproduce uses the declaration timeout, then the configured
 * test timeout / CLI timeout fallback.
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
        preserved: NOTHING_CHANGED,
      })
    }
    const artifactFiles = resolvePatternFiles(input.files, declaration.artifacts)
    if (artifactFiles.length === 0) {
      throw new AtlasError({
        code: ATLAS_CODES.provingValidationConfigMismatch,
        message: `Generated artifact declaration ${declaration.id} matches no artifact files`,
        why: `artifact patterns ${declaration.artifacts.join(', ')} matched none of the files in the porting worktree`,
        fix: 'Correct porting.authoritativeImplementation.generatedArtifacts in atlas.config.json, then retry',
        preserved: NOTHING_CHANGED,
      })
    }
    const worktreeArtifacts = artifactFilesWithHashes(input.worktreePath, input.files, declaration)
    const sourceHashes: FileHash[] = sourceFiles.map((file) => ({
      path: file,
      sha256: safeFileSha256(input.worktreePath, file),
    }))
    const timeoutMs = declaration.timeoutMs ?? input.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
    assertTimeoutBound(timeoutMs, `generatedArtifacts ${declaration.id}`)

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
            timeoutMs,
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
            preserved: NOTHING_CHANGED,
          })
        }
        if (error instanceof AtlasError && error.code === ATLAS_CODES.runCancelled) throw error
        if (error instanceof AtlasError && error.code === ATLAS_CODES.toolTimeout) {
          throw new AtlasError({
            code: ATLAS_CODES.provingGeneratedArtifactTimeout,
            message: `The reproduce command for generated artifact declaration ${declaration.id} timed out`,
            why: error.message,
            fix: 'Regenerate the declared artifacts within the configured timeout, or raise generatedArtifacts.timeoutMs, then retry',
            preserved: NOTHING_CHANGED,
          })
        }
        throw new AtlasError({
          code: ATLAS_CODES.provingGeneratedArtifactInvalid,
          message: `The reproduce command for generated artifact declaration ${declaration.id} could not run`,
          why: error instanceof Error ? error.message : String(error),
          fix: 'Correct the generatedArtifacts reproduce argv, then retry',
          preserved: NOTHING_CHANGED,
        })
      }
      if (code !== 0) {
        const detail = [stdout.trim(), stderr.trim()].filter((part) => part !== '').join(' | ')
        throw new AtlasError({
          code: ATLAS_CODES.provingGeneratedArtifactInvalid,
          message: `The reproduce command for generated artifact declaration ${declaration.id} exited ${code}`,
          why: detail === '' ? 'the reproduce command exited non-zero with no output' : detail,
          fix: 'Fix the reproduce command or the authoritative sources, then retry',
          preserved: NOTHING_CHANGED,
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
          preserved: NOTHING_CHANGED,
        })
      }
      const record: GeneratedArtifactRecord = {
        id: declaration.id,
        sources: sourceHashes,
        artifacts: worktreeArtifacts,
        reproduce: [...declaration.reproduce],
        state: 'reproduced',
      }
      if (timeoutMs !== undefined) record.timeoutMs = timeoutMs
      records.push(record)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  }
  return records
}

/**
 * Rebuild generated artifact records from the current worktree content after
 * validation and tests. Hashes therefore describe the exact tested revision.
 */
export function generatedArtifactRecordsAtState(
  worktreePath: string,
  files: readonly string[],
  contract: AuthoritativeImplementationConfig,
  timeoutMs?: number | undefined,
  hashes?: readonly FileHash[],
): GeneratedArtifactRecord[] {
  const declarations = effectiveGeneratedArtifacts(contract)
  const byPath = new Map((hashes ?? []).map((entry) => [entry.path, entry.sha256]))
  const hashFor = (file: string): string => byPath.get(file) ?? safeFileSha256(worktreePath, file)
  return declarations.map((declaration) => {
    const sourceFiles = resolvePatternFiles(files, declaration.sources)
    const artifactFiles = resolvePatternFiles(files, declaration.artifacts)
    const effectiveTimeout =
      declaration.timeoutMs ?? (timeoutMs === undefined ? undefined : timeoutMs)
    const record: GeneratedArtifactRecord = {
      id: declaration.id,
      sources: sourceFiles.map((file) => ({
        path: file,
        sha256: hashFor(file),
      })),
      artifacts: artifactFiles.map((file) => ({
        path: file,
        sha256: hashFor(file),
      })),
      reproduce: [...declaration.reproduce],
      state: 'reproduced',
    }
    if (effectiveTimeout !== undefined) record.timeoutMs = effectiveTimeout
    return record
  })
}
