import type {
  LeannessCompatibilityEntry,
  LeannessCompatibilityKind,
  LeannessCompatibilitySurface,
  LeannessDuplicateImplementation,
  LeannessDuplicateName,
  NormalizedLeanness,
} from '../../shared/contracts.ts'
import type { AuthoritativeImplementationConfig } from '../workspace/config.ts'
import {
  findUndeclaredRuntimeDuplicates,
  isAuthoritativeSource,
  isDeclaredGeneratedArtifact,
  isRuntimeTwinCandidate,
  isTestPath,
  matchesPathPattern,
} from './validation-contract.ts'

/**
 * Normalized leanness helpers (decision D41, issue #200).
 *
 * Classification is config-driven, never language-specific: the E1
 * authoritative implementation contract decides which paths are authored
 * implementation sources and which are reproducibly generated artifacts;
 * runtime twin candidates reuse the same contract patterns, and the
 * remaining categories are documented path-name conventions. Nothing here
 * scans TypeScript only, and no universal size threshold exists: figures
 * are recorded evidence, and the owner gate policy (the existing single-use
 * helper breach) is unchanged.
 *
 * Structural measures (declarations, exports, single-use helpers,
 * compatibility surfaces) are computed over the final tree at one explicit
 * snapshot (base commit, head commit, tree hash), so a later commit cannot
 * silently stale them. Declaration recognition is line-based and
 * deliberately bounded: it covers common function/class/arrow/assignment
 * declaration shapes across several language families, and anything outside
 * those shapes is simply not counted, never guessed.
 */

export const LEANNESS_CATEGORIES = [
  'authoredImplementation',
  'generatedArtifacts',
  'tests',
  'documentation',
  'configuration',
  'duplicateImplementations',
  'other',
] as const
export type LeannessCategory = (typeof LEANNESS_CATEGORIES)[number]

const DOCUMENTATION_EXTENSIONS = new Set(['.md', '.mdx', '.rst', '.txt', '.adoc', '.asciidoc'])
const CONFIGURATION_EXTENSIONS = new Set([
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.env',
  '.properties',
  '.lock',
])

function pathSegments(repoRelativePath: string): string[] {
  return repoRelativePath.split('/').filter((part) => part !== '' && part !== '.')
}

function baseName(repoRelativePath: string): string {
  return pathSegments(repoRelativePath).pop() ?? repoRelativePath
}

function extensionOf(repoRelativePath: string): string {
  const base = baseName(repoRelativePath)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

function stemOf(repoRelativePath: string): string {
  const base = baseName(repoRelativePath)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(0, dot) : base
}

/** Whether a path uses the documented documentation path/extension convention. */
export function isDocumentationPath(repoRelativePath: string): boolean {
  const segments = pathSegments(repoRelativePath).map((part) => part.toLowerCase())
  const base = segments[segments.length - 1] ?? ''
  if (
    segments
      .slice(0, -1)
      .some((part) => part === 'docs' || part === 'doc' || part === 'documentation')
  ) {
    return true
  }
  if (
    base.startsWith('readme') ||
    base.startsWith('changelog') ||
    base.startsWith('license') ||
    base.startsWith('notice') ||
    base.startsWith('contributing')
  ) {
    return true
  }
  return DOCUMENTATION_EXTENSIONS.has(extensionOf(repoRelativePath))
}

/** Whether a path uses the documented configuration path/extension convention. */
export function isConfigurationPath(repoRelativePath: string): boolean {
  const segments = pathSegments(repoRelativePath).map((part) => part.toLowerCase())
  if (
    segments
      .slice(0, -1)
      .some((part) => part === 'config' || part === 'configs' || part === '.config')
  ) {
    return true
  }
  return CONFIGURATION_EXTENSIONS.has(extensionOf(repoRelativePath))
}

/**
 * Category of one path: declared generated artifact first (never authored
 * code), then a measured duplicate implementation overhead, then tests,
 * documentation, configuration, declared authoritative implementation, and
 * finally other. Generated wins over every classification so a declared
 * artifact that also matches a source pattern is still excluded from
 * authored code; duplicate wins over authored for the same reason.
 */
export function classifyLeannessPath(
  repoRelativePath: string,
  contract: AuthoritativeImplementationConfig,
  duplicatePaths: ReadonlySet<string>,
): LeannessCategory {
  if (isDeclaredGeneratedArtifact(contract, repoRelativePath)) return 'generatedArtifacts'
  if (duplicatePaths.has(repoRelativePath)) return 'duplicateImplementations'
  if (isTestPath(repoRelativePath)) return 'tests'
  if (isDocumentationPath(repoRelativePath)) return 'documentation'
  if (isConfigurationPath(repoRelativePath)) return 'configuration'
  if (isAuthoritativeSource(contract, repoRelativePath)) return 'authoredImplementation'
  return 'other'
}

/** Line count identical to the existing leanness convention (no trailing empty line). */
export function countLeannessLines(text: string): number {
  if (text === '') return 0
  const lines = text.split('\n')
  return text.endsWith('\n') ? lines.length - 1 : lines.length
}

export interface DuplicateImplementationScanInput {
  files: readonly string[]
  contract: AuthoritativeImplementationConfig
  /** Text content at the snapshot, or null for binary/unreadable. */
  contentFor: (path: string) => string | null
  /** SHA-256 for a path when already computed by the caller; optional. */
  digestFor?: ((path: string) => string | undefined) | undefined
}

/**
 * Hand-maintained duplicate implementations counted as production overhead:
 * (1) same-stem runtime twins found by the E1 duplicate detection,
 * (2) declared runtime-twin candidates that share a stem with another
 * declared authoritative source (both declared into runtimeTwins, so E1
 * authenticity exempts them; classified here as overhead instead of
 * authored implementation), and (3) byte-identical authored files.
 * Declared reproducibly generated artifacts are never duplicates.
 */
export function detectDuplicateImplementations(
  input: DuplicateImplementationScanInput,
): LeannessDuplicateImplementation[] {
  const { files, contract } = input
  const generated = new Set(files.filter((file) => isDeclaredGeneratedArtifact(contract, file)))
  const found = new Map<
    string,
    { duplicateOf: string; reason: LeannessDuplicateImplementation['reason'] }
  >()
  const add = (
    path: string,
    duplicateOf: string,
    reason: LeannessDuplicateImplementation['reason'],
  ): void => {
    if (path === duplicateOf || generated.has(path)) return
    if (!found.has(path)) found.set(path, { duplicateOf, reason })
  }

  for (const duplicate of findUndeclaredRuntimeDuplicates(files, contract)) {
    add(duplicate.duplicate, duplicate.source, 'runtime-twin')
  }

  const authoritative = files
    .filter((file) => isAuthoritativeSource(contract, file) && !generated.has(file))
    .sort()
  const byStem = new Map<string, string[]>()
  for (const file of authoritative) {
    const stem = stemOf(file)
    const list = byStem.get(stem) ?? []
    list.push(file)
    byStem.set(stem, list)
  }
  for (const group of byStem.values()) {
    if (group.length < 2) continue
    const candidatesInGroup = group.filter((file) => isRuntimeTwinCandidate(file, contract))
    if (candidatesInGroup.length === 0) continue
    const primary = group.find((file) => !isRuntimeTwinCandidate(file, contract)) ?? group[0]
    if (primary === undefined) continue
    for (const file of group) {
      if (file === primary) continue
      if (isRuntimeTwinCandidate(file, contract)) add(file, primary, 'runtime-twin')
    }
  }

  const byDigest = new Map<string, string[]>()
  for (const file of authoritative) {
    if (found.has(file)) continue
    const digest = input.digestFor?.(file)
    if (digest === undefined || digest === '') continue
    const list = byDigest.get(digest) ?? []
    list.push(file)
    byDigest.set(digest, list)
  }
  for (const group of byDigest.values()) {
    if (group.length < 2) continue
    const sorted = [...group].sort()
    const primary = sorted[0]
    if (primary === undefined) continue
    for (const file of sorted.slice(1)) add(file, primary, 'identical-content')
  }

  const entries: LeannessDuplicateImplementation[] = []
  for (const path of [...found.keys()].sort()) {
    const detail = found.get(path)
    if (detail === undefined) continue
    const text = input.contentFor(path)
    entries.push({
      path,
      duplicateOf: detail.duplicateOf,
      reason: detail.reason,
      lines: text === null ? 0 : countLeannessLines(text),
    })
  }
  return entries
}

// ---------------------------------------------------------------------------
// Structural final-tree analysis: declarations, helpers, exports,
// compatibility surfaces. All patterns are line-based and language-generic
// across common declaration shapes; unrecognised shapes are omitted openly.
// ---------------------------------------------------------------------------

const DECLARATION_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[(<]/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|<[^>]*>|[\w$]+)\s*(?::[^=]+)?=>/,
  /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/,
  /^\s*def\s+([A-Za-z_][\w]*)\s*\(/,
  /^\s*func\s+(?:\([^)]*\)\s+)?([A-Za-z_][\w]*)\s*[(]/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][\w]*)\s*[<(]/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/,
]

const EXPORTED_BLOCK_PATTERN = /^\s*export\s*\{([^}]*)\}\s*(?:from\s+['"][^'"]+['"])?\s*;?\s*$/
const EXPORTED_MEMBER_PATTERN = /^\s*(?:module\.exports\.|exports\.)([A-Za-z_$][\w$]*)\s*=/
const ALIAS_ASSIGNMENT_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*;?\s*$/,
  /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*;?\s*$/,
  /^([A-Za-z_][\w]*)\s*=\s*([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)\s*$/,
]
const WRAPPER_LINE_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*return\s+(?:await\s+)?(?:(new)\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\([^)]*\)\s*;?\s*\}\s*$/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]+)?=>\s*(?:\{\s*return\s+)?(?:(new)\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\([^)]*\)\s*;?\s*\}?\s*$/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*return\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*;?\s*\}\s*$/,
  /^\s*def\s+([A-Za-z_][\w]*)\s*\([^)]*\)\s*(?:->[^:]+)?:\s*return\s+(?:(new)\s+)?([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)\s*\([^)]*\)\s*$/,
  /^\s*func\s+(?:\([^)]*\)\s+)?([A-Za-z_][\w]*)\s*\([^)]*\)[^{]*\{\s*return\s+(?:(new)\s+)?([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)\s*\([^)]*\)\s*;?\s*\}\s*$/,
]
const FUNCTION_HEADER_PATTERN =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*$/
const ARROW_HEADER_PATTERN =
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]+)?=>\s*\{\s*$/
const PYTHON_DEF_HEADER_PATTERN = /^\s*def\s+([A-Za-z_][\w]*)\s*\([^)]*\)\s*(?:->[^:]+)?:\s*$/
const GO_FUNC_HEADER_PATTERN = /^\s*func\s+(?:\([^)]*\)\s+)?([A-Za-z_][\w]*)\s*\([^)]*\)[^{]*\{\s*$/
const RETURN_CALL_PATTERN =
  /^\s*return\s+(?:await\s+)?(?:(new)\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\([^)]*\)\s*;?\s*$/
const PLACEHOLDER_VALUE_PATTERN =
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(null|undefined|void\s+0|None|nil)\s*;?\s*$/
const EMPTY_BODY_PATTERN =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*))\s*(?:\([^)]*\))?\s*(?::[^{]+)?\{\s*\}\s*$/
const TRIVIAL_RETURN_PATTERN = /^\s*return\s+(?:null|undefined|void\s+0|None|nil)\s*;?\s*$/
const PLACEHOLDER_NAME_PATTERN = /placeholder|stub|todo/i
const NON_ALIAS_TARGETS = new Set(['null', 'undefined', 'true', 'false', 'none', 'nil', 'void'])

interface DeclarationLocation {
  name: string
  path: string
  line: number
  exported: boolean
  placeholderShape: boolean
  callable: boolean
}

interface RawCompatibility {
  kind: LeannessCompatibilityKind
  name: string
  file: string
  target?: string | undefined
}

function declarationNameOf(line: string): string | null {
  for (const pattern of DECLARATION_PATTERNS) {
    const match = pattern.exec(line)
    if (match?.[1] !== undefined) return match[1]
  }
  return null
}

/** Function, arrow, class and module-style declarations, excluding plain const values. */
function isCallableDeclarationLine(line: string): boolean {
  return DECLARATION_PATTERNS.slice(0, 6).some((pattern) => pattern.test(line))
}

function isExportedLine(line: string): boolean {
  return (
    /^\s*export\b/.test(line) ||
    /^\s*public\b/.test(line) ||
    /^\s*module\.exports\b/.test(line) ||
    /^\s*exports\./.test(line)
  )
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function countIdentifier(text: string, name: string): number {
  const matches = text.match(new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`, 'g'))
  return matches === null ? 0 : matches.length
}

function compatibilityKindForCall(target: string, explicitNew: boolean): LeannessCompatibilityKind {
  if (explicitNew) return 'duplicated-constructor'
  const leaf = target.split('.').pop() ?? target
  return /^[A-Z]/.test(leaf) ? 'duplicated-constructor' : 'wrapper'
}

function scanFileStructure(
  file: string,
  text: string,
): {
  declarations: DeclarationLocation[]
  compatibility: RawCompatibility[]
  exportedNames: Array<{ name: string; path: string }>
} {
  const lines = text.split('\n')
  const declarations: DeclarationLocation[] = []
  const compatibility: RawCompatibility[] = []
  const exportedNames: Array<{ name: string; path: string }> = []
  const seenCompatibility = new Set<string>()
  const addCompatibility = (entry: RawCompatibility): void => {
    const key = `${entry.kind}:${entry.file}:${entry.name}:${entry.target ?? ''}`
    if (seenCompatibility.has(key)) return
    seenCompatibility.add(key)
    compatibility.push(entry)
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string
    const lineNumber = index + 1
    const declaration = declarationNameOf(line)
    if (declaration !== null) {
      const exported = isExportedLine(line)
      let placeholderShape =
        PLACEHOLDER_NAME_PATTERN.test(declaration) || EMPTY_BODY_PATTERN.test(line)
      if (!placeholderShape) {
        let bodyIndex = index + 1
        while (bodyIndex < lines.length && (lines[bodyIndex] as string).trim() === '') {
          bodyIndex += 1
        }
        const bodyLine = lines[bodyIndex]
        if (bodyLine !== undefined && TRIVIAL_RETURN_PATTERN.test(bodyLine)) {
          const closeLine = lines[bodyIndex + 1]
          const closesHere =
            closeLine === undefined ||
            /^\s*}\s*;?\s*$/.test(closeLine) ||
            bodyLine.startsWith('    ') ||
            bodyLine.startsWith('\t')
          if (closesHere) placeholderShape = true
        }
      }
      declarations.push({
        name: declaration,
        path: file,
        line: lineNumber,
        exported,
        placeholderShape,
        callable: isCallableDeclarationLine(line),
      })
      if (exported) exportedNames.push({ name: declaration, path: file })
    }
    const placeholderValue = PLACEHOLDER_VALUE_PATTERN.exec(line)
    if (placeholderValue?.[1] !== undefined) {
      const name = placeholderValue[1]
      if (declarations.every((entry) => entry.name !== name || entry.line !== lineNumber)) {
        declarations.push({
          name,
          path: file,
          line: lineNumber,
          exported: isExportedLine(line),
          placeholderShape: true,
          callable: false,
        })
      }
      if (isExportedLine(line)) exportedNames.push({ name, path: file })
    }

    for (const pattern of ALIAS_ASSIGNMENT_PATTERNS) {
      const match = pattern.exec(line)
      if (match?.[1] !== undefined && match[2] !== undefined) {
        if (NON_ALIAS_TARGETS.has(match[2].toLowerCase())) continue
        addCompatibility({
          kind: 'alias',
          name: match[1],
          target: match[2],
          file,
        })
      }
    }
    const exportBlock = EXPORTED_BLOCK_PATTERN.exec(line)
    if (exportBlock?.[1] !== undefined) {
      for (const part of exportBlock[1].split(',')) {
        const pieces = part.trim().split(/\s+as\s+/)
        const origin = pieces[0]
        const alias = pieces[1]
        if (
          pieces.length === 2 &&
          origin !== undefined &&
          alias !== undefined &&
          origin !== '' &&
          alias !== ''
        ) {
          const aliasName = alias.trim()
          addCompatibility({
            kind: 'alias',
            name: aliasName,
            target: origin.trim(),
            file,
          })
          exportedNames.push({ name: aliasName, path: file })
        } else if (pieces.length === 1 && origin !== undefined && origin !== '') {
          exportedNames.push({ name: origin.trim(), path: file })
        }
      }
    }
    const memberExport = EXPORTED_MEMBER_PATTERN.exec(line)
    if (memberExport?.[1] !== undefined) {
      exportedNames.push({ name: memberExport[1], path: file })
    }

    for (const pattern of WRAPPER_LINE_PATTERNS) {
      const match = pattern.exec(line)
      if (match?.[1] !== undefined) {
        const target = match[3] ?? match[2] ?? ''
        if (target !== '') {
          addCompatibility({
            kind: compatibilityKindForCall(target, match[2] === 'new'),
            name: match[1],
            target,
            file,
          })
        }
      }
    }

    const headerName =
      FUNCTION_HEADER_PATTERN.exec(line)?.[1] ??
      ARROW_HEADER_PATTERN.exec(line)?.[1] ??
      PYTHON_DEF_HEADER_PATTERN.exec(line)?.[1] ??
      GO_FUNC_HEADER_PATTERN.exec(line)?.[1]
    if (headerName !== undefined) {
      let bodyIndex = index + 1
      while (bodyIndex < lines.length && (lines[bodyIndex] as string).trim() === '') {
        bodyIndex += 1
      }
      const bodyLine = lines[bodyIndex]
      if (bodyLine !== undefined) {
        const returnMatch = RETURN_CALL_PATTERN.exec(bodyLine)
        if (returnMatch?.[2] !== undefined) {
          addCompatibility({
            kind: compatibilityKindForCall(returnMatch[2], returnMatch[1] === 'new'),
            name: headerName,
            target: returnMatch[2],
            file,
          })
        }
      }
    }
  }
  return { declarations, compatibility, exportedNames }
}

function groupDuplicateNames(
  entries: readonly { name: string; path: string }[],
): LeannessDuplicateName[] {
  const byName = new Map<string, string[]>()
  for (const entry of entries) {
    const paths = byName.get(entry.name) ?? []
    paths.push(entry.path)
    byName.set(entry.name, paths)
  }
  const duplicates: LeannessDuplicateName[] = []
  for (const [name, paths] of byName) {
    if (paths.length < 2) continue
    duplicates.push({ name, paths: [...paths].sort() })
  }
  return duplicates.sort((a, b) => a.name.localeCompare(b.name))
}

export interface AuthoredLeannessAnalysisInput {
  authoredFiles: readonly string[]
  contentFor: (path: string) => string | null
  contract: AuthoritativeImplementationConfig
  /** The existing single-use helper list mapped into normalized helpers. */
  singleUseHelpers: readonly string[]
}

/**
 * Analyze the final-tree authored implementation files: helpers, duplicate
 * declarations/exports, and compatibility surface entries. Every result is
 * measured against the same snapshot content the caller supplies.
 */
export function analyzeAuthoredLeanness(input: AuthoredLeannessAnalysisInput): {
  helpers: NormalizedLeanness['helpers']
  compatibilitySurface: LeannessCompatibilitySurface
} {
  const files = [...input.authoredFiles].sort()
  const texts = new Map<string, string>()
  const declarations: DeclarationLocation[] = []
  const rawCompatibility: RawCompatibility[] = []
  const exportedNames: Array<{ name: string; path: string }> = []
  for (const file of files) {
    const text = input.contentFor(file)
    if (text === null) continue
    texts.set(file, text)
    const scanned = scanFileStructure(file, text)
    declarations.push(...scanned.declarations)
    rawCompatibility.push(...scanned.compatibility)
    exportedNames.push(...scanned.exportedNames)
  }

  const declaredNames = new Set(declarations.map((entry) => entry.name))
  const counts = new Map<string, number>()
  for (const name of declaredNames) {
    let total = 0
    for (const text of texts.values()) total += countIdentifier(text, name)
    counts.set(name, total)
  }
  const unusedCandidates = new Set(
    declarations
      .filter((entry) => entry.callable || entry.placeholderShape)
      .map((entry) => entry.name),
  )
  const unused = [...unusedCandidates].filter((name) => (counts.get(name) ?? 0) <= 1).sort()

  const duplicateDeclarations = groupDuplicateNames(
    declarations.map((entry) => ({ name: entry.name, path: entry.path })),
  )
  const duplicateExports = groupDuplicateNames(exportedNames)

  for (const declaration of declarations) {
    const occurrenceCount = counts.get(declaration.name) ?? 0
    const isUnused = occurrenceCount <= 1
    const isTrivialPlaceholder =
      declaration.placeholderShape || PLACEHOLDER_NAME_PATTERN.test(declaration.name)
    if (!isUnused || !isTrivialPlaceholder) continue
    rawCompatibility.push({
      kind: 'unused-placeholder',
      name: declaration.name,
      file: declaration.path,
    })
  }

  const declarationsConfig = input.contract.compatibility?.requiredPublicApi ?? []
  const entries: LeannessCompatibilityEntry[] = rawCompatibility.map((raw) => {
    const matchedDeclaration = declarationsConfig.find(
      (declaration) =>
        (declaration.name !== undefined && declaration.name === raw.name) ||
        (declaration.path !== undefined && matchesPathPattern(raw.file, declaration.path)),
    )
    const declarationText =
      matchedDeclaration === undefined
        ? undefined
        : matchedDeclaration.name !== undefined
          ? `compatibility.requiredPublicApi name:${matchedDeclaration.name}${matchedDeclaration.reason === undefined ? '' : ` (${matchedDeclaration.reason})`}`
          : `compatibility.requiredPublicApi path:${matchedDeclaration.path}${matchedDeclaration.reason === undefined ? '' : ` (${matchedDeclaration.reason})`}`
    const entry: LeannessCompatibilityEntry = {
      kind: raw.kind,
      name: raw.name,
      file: raw.file,
      required: matchedDeclaration !== undefined,
      ...(raw.target === undefined ? {} : { target: raw.target }),
      ...(declarationText === undefined ? {} : { declaration: declarationText }),
    }
    return entry
  })
  entries.sort(
    (a, b) =>
      a.file.localeCompare(b.file) || a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind),
  )
  const compatibilitySurface: LeannessCompatibilitySurface = {
    requiredPublicApi: entries.filter((entry) => entry.required),
    unnecessary: entries.filter((entry) => !entry.required),
    aliases: entries.filter((entry) => entry.kind === 'alias'),
    wrappers: entries.filter((entry) => entry.kind === 'wrapper'),
    duplicatedConstructors: entries.filter((entry) => entry.kind === 'duplicated-constructor'),
    unusedPlaceholders: entries.filter((entry) => entry.kind === 'unused-placeholder'),
  }

  return {
    helpers: {
      singleUse: [...input.singleUseHelpers],
      unused,
      duplicateDeclarations,
      duplicateExports,
    },
    compatibilitySurface,
  }
}

/** Empty file measure helper for callers assembling normalized records. */
export function emptyFileMeasure(): { files: number; lines: number } {
  return { files: 0, lines: 0 }
}

/** Empty diff measure helper for callers assembling normalized records. */
export function emptyDiffMeasure(): { added: number; deleted: number } {
  return { added: 0, deleted: 0 }
}
