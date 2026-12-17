import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, extname, join, posix } from 'node:path'
import type { Edge, Node } from '../../shared/contracts.ts'
import {
  type Contradiction,
  type DiscoveryEvidence,
  type DiscoveryEvidenceKind,
  type DiscoveryExclusion,
  type DiscoveryTierStatus,
  type DiscoveryUnit,
  type DiscoveryUnitRole,
  discoveryEvidenceKindSchema,
  discoverySlug,
  discoveryUnitId,
  type UnresolvedDependency,
} from '../../shared/discovery.ts'

/**
 * Generic structural capability discovery (ticket #212, decision D36).
 *
 * This pass never executes source code and never writes inside the pinned
 * source export: it reads the pinned export tree as text and derives
 * structural candidates from common stack shapes (web routes and screens,
 * navigation manifests, command handlers, entry points, use cases, data
 * modules and imports). It is intentionally generic: no agent-desk path,
 * folder name or framework is hardcoded as a requirement. Every candidate
 * and unit keeps file, line, symbol and optional graph-node provenance, and
 * tier outcomes stay honest: a library with no applicable structure gets
 * genuinely-not-applicable with a structural rationale, while source files
 * this extractor cannot parse get extraction-unavailable, never a fabricated
 * Tier 0 or Tier 1.
 */

export interface StructuralCandidate {
  anchor: string
  name: string
  description: string
  entryPoints: string[]
  units: DiscoveryUnit[]
  exclusions: DiscoveryExclusion[]
  evidence: DiscoveryEvidence[]
  confidence: number
  uncertainty: string[]
  contradictions: Contradiction[]
  unresolvedDependencies: UnresolvedDependency[]
}

export interface StructuralExtractionInput {
  sourceRepo: string
  sourceCommit: string
  exportDir: string
  /** Current graph nodes of the source repo, for optional node provenance. */
  graphNodes?: readonly Node[] | undefined
  graphEdges?: readonly Edge[] | undefined
}

export interface StructuralExtractionResult {
  sourceRepo: string
  sourceCommit: string
  tierOutcomes: DiscoveryTierStatus[]
  candidates: StructuralCandidate[]
  supportUnits: DiscoveryUnit[]
  unassignedFiles: DiscoveryExclusion[]
  /** Source files that could not be parsed (unsupported formats, binary, oversized). */
  extractionGaps: DiscoveryExclusion[]
  contradictions: Contradiction[]
}

const IGNORED_DIRS = new Set([
  '.git',
  '.atlas',
  '.cache',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'obj',
  'bin',
])

const DOC_CONFIG_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.lock',
  '.mod',
  '.sum',
  '.ini',
  '.cfg',
  '.xml',
  '.html',
  '.css',
  '.scss',
])

/**
 * Non-source extensions ignored by capability discovery: images, fonts,
 * media, office documents, email, archives, compiled binaries, data files,
 * logs, source maps and build/automation metadata. They are not source
 * files the structural extractor failed to parse, so they never become
 * extraction gaps or capability units. Unsupported source-language
 * extensions (for example .scala or .swift) still become extraction gaps.
 */
const NON_SOURCE_EXTENSIONS = new Set([
  // images and icons
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.ico',
  '.bmp',
  '.tif',
  '.tiff',
  '.avif',
  '.heic',
  // fonts
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  // audio and video
  '.mp3',
  '.wav',
  '.ogg',
  '.flac',
  '.mp4',
  '.mov',
  '.avi',
  '.webm',
  '.mkv',
  // documents, presentations, spreadsheets, email
  '.pdf',
  '.ppt',
  '.pptx',
  '.xls',
  '.xlsx',
  '.doc',
  '.docx',
  '.odt',
  '.ods',
  '.odp',
  '.rtf',
  '.eml',
  '.msg',
  // archives and packages
  '.zip',
  '.gz',
  '.tgz',
  '.tar',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.jar',
  '.war',
  '.whl',
  '.egg',
  // compiled artifacts and binaries
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.o',
  '.a',
  '.lib',
  '.class',
  '.pyc',
  '.pyo',
  '.wasm',
  // data and database files
  '.sqlite',
  '.sqlite3',
  '.db',
  '.csv',
  '.tsv',
  '.parquet',
  // logs and source maps
  '.log',
  '.map',
  '.tsbuildinfo',
  // build and automation metadata
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.ps1',
  '.psm1',
  '.bat',
  '.cmd',
  '.command',
  '.mk',
  '.make',
  '.cmake',
  '.gradle',
  '.props',
  '.targets',
  '.sln',
  '.csproj',
  '.vbproj',
  '.fsproj',
  '.pbxproj',
  '.plist',
  '.entitlements',
  '.tf',
  '.tfvars',
  '.nix',
  '.env',
])

const MAX_FILE_BYTES = 512 * 1024

type Language = 'js' | 'py' | 'go' | 'rb' | 'java' | 'kt' | 'vue' | 'svelte'

interface SourceFile {
  path: string
  text: string
  lines: string[]
  ext: string
  language: Language
  isTest: boolean
}

interface SymbolInfo {
  name: string
  line: number
}

interface RouteSignal {
  method: string | undefined
  path: string
  file: string
  line: number
  symbol: string | undefined
  pointer: string
}

interface CommandSignal {
  name: string
  file: string
  line: number
  symbol: string | undefined
  pointer: string
}

interface NavSignal {
  label: string
  href: string
  file: string
  line: number
  pointer: string
}

interface UnitSeed {
  file: string
  anchor: string
  role: DiscoveryUnitRole
  title: string
  line?: number
  symbols: string[]
  evidence: DiscoveryEvidence[]
  entryPoints: string[]
  confidence: number
  uncertainty: string[]
}

function extensionOf(file: string): string {
  return extname(file).toLowerCase()
}

function languageOfFile(file: string): Language | null {
  const ext = extensionOf(file)
  if (ext === '.py') return 'py'
  if (ext === '.go') return 'go'
  if (ext === '.rb') return 'rb'
  if (ext === '.java') return 'java'
  if (ext === '.kt') return 'kt'
  if (ext === '.vue') return 'vue'
  if (ext === '.svelte') return 'svelte'
  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) return 'js'
  return null
}

function isTestPath(path: string): boolean {
  const lower = path.replace(/\\/g, '/').toLowerCase()
  const segments = lower.split('/').filter((segment) => segment !== '')
  const filename = segments[segments.length - 1] ?? ''
  const dirs = segments.slice(0, -1)
  if (dirs.some((segment) => ['test', 'tests', '__tests__', 'spec', 'e2e'].includes(segment))) {
    return true
  }
  return (
    /\.(test|spec)\.[a-z0-9]+$/.test(filename) ||
    filename.endsWith('_test.go') ||
    filename.endsWith('_test.py') ||
    filename.endsWith('_spec.rb') ||
    /^test_.*\.py$/.test(filename)
  )
}

function walkFiles(root: string, prefix = ''): string[] {
  const found: string[] = []
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
  try {
    entries = readdirSync(join(root, prefix), { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue
      found.push(...walkFiles(root, relative))
    } else if (entry.isFile()) {
      found.push(relative)
    }
  }
  return found
}

function readTextFile(root: string, file: string): string | null {
  try {
    const full = join(root, ...file.split('/'))
    const stat = statSync(full)
    if (stat.size > MAX_FILE_BYTES) return null
    const text = readFileSync(full, 'utf8')
    if (text.includes('\u0000')) return null
    return text
  } catch {
    return null
  }
}

function pointerOf(file: string, line: number | undefined): string {
  return line === undefined ? file : `${file}:${line}`
}

function lineOf(text: string, index: number): number {
  let line = 1
  for (let at = 0; at < index && at < text.length; at += 1) {
    if (text[at] === '\n') line += 1
  }
  return line
}

/** Find the first line index (1-based) containing a literal snippet. */
function lineContaining(lines: readonly string[], snippet: string): number {
  for (let index = 0; index < lines.length; index += 1) {
    if ((lines[index] ?? '').includes(snippet)) return index + 1
  }
  return 1
}

function goBraceDelta(line: string): number {
  let delta = 0
  for (const character of line) {
    if (character === '{') delta += 1
    else if (character === '}') delta -= 1
  }
  return delta
}

/**
 * Package-level Go declarations (no receivers): funcs, types, vars and consts.
 * Grouped const/var/type specs are read only at brace depth zero so struct
 * fields and interface methods never become package symbols.
 */
function goPackageSymbols(text: string): SymbolInfo[] {
  const symbols: SymbolInfo[] = []
  const sourceLines = text.split('\n')
  const codeLines = maskGoCode(text).split('\n')
  let block: 'const' | 'var' | 'type' | null = null
  let depth = 0
  for (let index = 0; index < sourceLines.length; index += 1) {
    const code = codeLines[index] ?? ''
    if (block !== null) {
      if (depth === 0 && /^\s*\)/.test(code)) {
        block = null
        depth += goBraceDelta(code)
        continue
      }
      if (depth === 0) {
        const spec = /^\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\b/.exec(code)
        if (spec?.[1] !== undefined) {
          for (const name of spec[1].split(/\s*,\s*/)) {
            if (name !== '_') symbols.push({ name, line: index + 1 })
          }
        }
      }
      depth += goBraceDelta(code)
      continue
    }
    if (depth === 0) {
      const startBlock = /^\s*(const|var|type)\s*\(\s*$/.exec(code.replace(/[ \t]+$/, ''))
      if (startBlock !== null) {
        block = startBlock[1] as 'const' | 'var' | 'type'
        depth += goBraceDelta(code)
        continue
      }
      // Package-level declarations sit outside braces; methods and local declarations do not.
      const patterns = [
        /^\s*func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/,
        /^\s*type\s+([A-Za-z_]\w*)\b/,
        /^\s*(?:const|var)\s+([A-Za-z_]\w*)\b/,
      ]
      for (const pattern of patterns) {
        const match = pattern.exec(code)
        if (match?.[1] !== undefined) {
          symbols.push({ name: match[1], line: index + 1 })
          break
        }
      }
    }
    depth += goBraceDelta(code)
  }
  return symbols
}

function extractSymbols(file: SourceFile): SymbolInfo[] {
  const symbols: SymbolInfo[] = []
  const patterns: RegExp[] =
    file.language === 'py'
      ? [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, /^\s*class\s+([A-Za-z_]\w*)\b/]
      : file.language === 'go'
        ? [
            /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/,
            /^\s*type\s+([A-Za-z_]\w*)\s+struct\b/,
            /^\s*(?:const|var)\s+([A-Za-z_]\w*)\b/,
          ]
        : file.language === 'rb'
          ? [/^\s*def\s+([A-Za-z_]\w*[!?=]?)/, /^\s*class\s+([A-Za-z_]\w*)\b/]
          : file.language === 'java' || file.language === 'kt'
            ? [
                /\bclass\s+([A-Za-z_]\w*)\b/,
                /\bfun\s+([A-Za-z_]\w*)\s*\(/,
                /\bdef\s+([A-Za-z_]\w*)\s*\(/,
              ]
            : [
                /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$]\w*)/,
                /^\s*(?:async\s+)?function\s+([A-Za-z_$]\w*)\s*\(/,
                /\bclass\s+([A-Za-z_$]\w*)\b/,
                /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=\s*(?:async\s*)?\(/,
                /\bexport\s+default\s+([A-Za-z_$]\w*)\b/,
              ]
  for (let index = 0; index < file.lines.length; index += 1) {
    const line = file.lines[index] ?? ''
    for (const pattern of patterns) {
      const match = pattern.exec(line)
      if (match !== null && match[1] !== undefined) {
        symbols.push({ name: match[1], line: index + 1 })
        break
      }
    }
  }
  return symbols
}

const ROLE_DIRS: Record<string, DiscoveryUnitRole> = {
  pages: 'screen',
  views: 'screen',
  screens: 'screen',
  routes: 'route',
  controllers: 'handler',
  handler: 'handler',
  handlers: 'handler',
  form: 'handler',
  forms: 'handler',
  services: 'service',
  service: 'service',
  usecases: 'service',
  usecase: 'service',
  'use-cases': 'service',
  domain: 'service',
  logic: 'service',
  components: 'component',
  models: 'data',
  repositories: 'data',
  repository: 'data',
  data: 'data',
  db: 'data',
  store: 'data',
  stores: 'data',
  commands: 'command',
  cli: 'command',
}

const GENERIC_ROOTS = new Set([
  'src',
  'app',
  'lib',
  'packages',
  'internal',
  'cmd',
  'server',
  'client',
  'backend',
  'frontend',
  'web',
  'api',
  'main',
  'modules',
  'pkg',
  'sources',
])

/**
 * Structural layer and plumbing directory names: they name where a piece
 * lives in the architecture, not the business domain it serves. Anchor
 * derivation looks past them for a domain directory or a domain token in
 * the file name, so files for one business capability group together across
 * layers while generic layer names do not become false capabilities.
 */
const LAYER_DIRS = new Set([
  ...GENERIC_ROOTS,
  'platform',
  'infrastructure',
  'storage',
  'sqlite',
  'postgres',
  'mysql',
  'database',
  'interfaces',
  'interface',
  'http',
  'middleware',
  'handler',
  'handlers',
  'form',
  'forms',
  'views',
  'view',
  'components',
  'component',
  'domain',
  'usecase',
  'usecases',
  'services',
  'service',
  'repositories',
  'repository',
  'models',
  'model',
  'controllers',
  'controller',
  'router',
  'routers',
  'util',
  'utils',
  'common',
  'shared',
  'config',
  'configs',
  'commands',
  'command',
  'cli',
])

/** File-name tokens that name a role or plumbing rather than a domain. */
const ROLE_TOKENS = new Set([
  'test',
  'tests',
  'spec',
  'specs',
  'route',
  'routes',
  'service',
  'services',
  'usecase',
  'usecases',
  'repository',
  'repositories',
  'repo',
  'handler',
  'handlers',
  'controller',
  'controllers',
  'entity',
  'entities',
  'error',
  'errors',
  'valueobject',
  'valueobjects',
  'form',
  'forms',
  'rules',
  'rule',
  'dto',
  'dtos',
  'common',
  'connection',
  'uow',
  'main',
  'index',
  'app',
  'server',
  'presenter',
  'presenters',
  'middleware',
  'query',
  'session',
  'template',
  'templates',
  'interface',
  'interfaces',
  'model',
  'models',
  'store',
  'stores',
  'db',
  'database',
  'table',
  'dao',
])

function segmentsOf(file: string): string[] {
  return file
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
}

function stripExtension(segment: string): string {
  const dot = segment.lastIndexOf('.')
  return dot > 0 ? segment.slice(0, dot) : segment
}

/** The structural anchor a file belongs to, from its path and not from AI naming. */
function anchorOfPath(file: string): string {
  const parts = segmentsOf(file)
  const last = parts[parts.length - 1] ?? file
  const stem = stripExtension(last)
  const dirs = parts.slice(0, -1)
  // A role directory names its domain by the segment after it when present.
  for (let index = 0; index < dirs.length; index += 1) {
    const segment = dirs[index] ?? ''
    if (ROLE_DIRS[segment] !== undefined) {
      const following = dirs[index + 1]
      if (
        following !== undefined &&
        !GENERIC_ROOTS.has(following) &&
        !LAYER_DIRS.has(following) &&
        ROLE_DIRS[following] === undefined
      ) {
        return discoverySlug(following)
      }
    }
  }
  const domainDirs = dirs.filter(
    (segment) =>
      !GENERIC_ROOTS.has(segment) && !LAYER_DIRS.has(segment) && ROLE_DIRS[segment] === undefined,
  )
  const domainDir = domainDirs[0]
  if (domainDir !== undefined) return discoverySlug(domainDir)
  const tokens = stem
    .split(/[^A-Za-z0-9]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token !== '')
  const domainToken = tokens.find((token) => token.length >= 3 && !ROLE_TOKENS.has(token))
  if (domainToken !== undefined) return discoverySlug(domainToken)
  return discoverySlug(stem)
}

function roleOfPath(file: string): DiscoveryUnitRole | null {
  const lower = file.toLowerCase()
  const parts = segmentsOf(file)
  const base = stripExtension(parts[parts.length - 1] ?? '').toLowerCase()
  const dirs = parts.slice(0, -1)
  if (/(screen|page|view)$/.test(base)) return 'screen'
  if (/(service|usecase)$/.test(base) || base.includes('use-case')) return 'service'
  if (/(handler|controller)$/.test(base)) return 'handler'
  if (/(repository|model|store|db|table|dao)$/.test(base)) return 'data'
  for (let index = dirs.length - 1; index >= 0; index -= 1) {
    const role = ROLE_DIRS[dirs[index] ?? '']
    if (role !== undefined) return role
  }
  if (lower.startsWith('pages/') || lower.includes('/pages/')) return 'screen'
  return null
}

const ENTRY_BASENAMES = new Set(['main', 'server', 'app', 'cli'])

function isEntryFile(file: string, manifestEntries: ReadonlySet<string>): boolean {
  const parts = segmentsOf(file)
  const base = stripExtension(parts[parts.length - 1] ?? '').toLowerCase()
  if (manifestEntries.has(file)) return true
  return ENTRY_BASENAMES.has(base)
}

function routeAnchorOf(routePath: string): string {
  const segments = routePath.split('/').filter((segment) => segment !== '')
  const first = segments.find((segment) => !segment.startsWith(':') && !segment.startsWith('{'))
  return discoverySlug(first ?? 'root')
}

interface ParsedFile {
  source: SourceFile
  symbols: SymbolInfo[]
  routes: RouteSignal[]
  commands: CommandSignal[]
}

function parseRoutes(file: SourceFile, symbols: SymbolInfo[]): RouteSignal[] {
  const routes: RouteSignal[] = []
  const add = (method: string | undefined, routePath: string, line: number, symbol?: string) => {
    const trimmed = routePath.trim()
    if (trimmed === '') return
    routes.push({
      method: method === undefined ? undefined : method.toUpperCase(),
      path: trimmed.startsWith('/') ? trimmed : `/${trimmed}`,
      file: file.path,
      line,
      symbol,
      pointer: pointerOf(file.path, line),
    })
  }
  const symbolAfter = (line: number): string | undefined => {
    for (const candidate of symbols) {
      if (candidate.line >= line && candidate.line <= line + 6) return candidate.name
    }
    return undefined
  }
  const source = file.text
  if (file.language === 'js' || file.language === 'vue' || file.language === 'svelte') {
    const callPattern =
      /\b(?:app|router|server|api|routes?|express)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/g
    let match = callPattern.exec(source)
    while (match !== null) {
      const line = lineOf(source, match.index)
      add(match[1], match[2] ?? '/', line, symbolAfter(line))
      match = callPattern.exec(source)
    }
    const routeTag = /<Route\b[^>]*\bpath\s*=\s*['"]([^'"]+)['"]/g
    match = routeTag.exec(source)
    while (match !== null) {
      const line = lineOf(source, match.index)
      add(undefined, match[1] ?? '/', line, symbolAfter(line))
      match = routeTag.exec(source)
    }
    const routeish =
      /(route|router|nav|menu|pages|views|screens|app|main)/i.test(file.path) &&
      !/package\.json$/i.test(file.path)
    if (routeish) {
      const pathKey = /\bpath\s*:\s*['"]([^'"]+)['"]/g
      match = pathKey.exec(source)
      while (match !== null) {
        const raw = match[1] ?? '/'
        if (raw.startsWith('/')) {
          const line = lineOf(source, match.index)
          add(undefined, raw, line, symbolAfter(line))
        }
        match = pathKey.exec(source)
      }
    }
    // File-based routes (Next.js / Remix style pages and app directories).
    const parts = segmentsOf(file.path)
    const fileBase = stripExtension(parts[parts.length - 1] ?? '').toLowerCase()
    const roleIndex = parts.findIndex((segment) => segment === 'pages' || segment === 'app')
    if (
      roleIndex >= 0 &&
      (fileBase === 'page' || fileBase === 'index' || roleIndex < parts.length - 1)
    ) {
      if (!/^(_|\[\.)/.test(fileBase) && fileBase !== 'layout' && fileBase !== 'error') {
        const routeParts = parts.slice(roleIndex + 1, -1)
        const lastPart = fileBase === 'page' || fileBase === 'index' ? '' : fileBase
        if (lastPart !== '') routeParts.push(lastPart)
        const routePath = `/${routeParts.filter((part) => !part.startsWith('(')).join('/')}`
        add('GET', routePath, 1)
      }
    }
  }
  if (file.language === 'py') {
    const decorator = /@\s*[\w.]+\.(route|get|post|put|patch|delete)\s*\(\s*['"]([^'"]+)['"]/g
    let match = decorator.exec(source)
    while (match !== null) {
      const line = lineOf(source, match.index)
      const kind = match[1] ?? 'route'
      add(kind === 'route' ? undefined : kind, match[2] ?? '/', line, symbolAfter(line))
      match = decorator.exec(source)
    }
    const django = /\b(?:path|re_path)\s*\(\s*['"]([^'"]+)['"]/g
    match = django.exec(source)
    while (match !== null) {
      const line = lineOf(source, match.index)
      add(undefined, match[1] ?? '/', line, symbolAfter(line))
      match = django.exec(source)
    }
  }
  if (file.language === 'go') {
    const goRoute =
      /\b(?:HandleFunc|GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\s*\(\s*"([^"]+)"/g
    let match = goRoute.exec(source)
    while (match !== null) {
      const line = lineOf(source, match.index)
      add(undefined, match[1] ?? '/', line, symbolAfter(line))
      match = goRoute.exec(source)
    }
  }
  return routes
}

function parseCommands(file: SourceFile, symbols: SymbolInfo[]): CommandSignal[] {
  const commands: CommandSignal[] = []
  const symbolAfter = (line: number): string | undefined => {
    for (const candidate of symbols) {
      if (candidate.line >= line && candidate.line <= line + 6) return candidate.name
    }
    return undefined
  }
  const add = (name: string, line: number, symbol?: string) => {
    const trimmed = name.trim()
    if (trimmed === '' || trimmed.startsWith('-')) return
    commands.push({
      name: trimmed,
      file: file.path,
      line,
      symbol,
      pointer: pointerOf(file.path, line),
    })
  }
  const source = file.text
  if (file.language === 'js' || file.language === 'vue' || file.language === 'svelte') {
    const patterns = [
      /\.command\s*\(\s*['"]([^'"]+)['"]/g,
      /\.add_parser\s*\(\s*['"]([^'"]+)['"]/g,
      /\.addCommand\s*\(\s*new\s+\w*Command\s*\(\s*['"]([^'"]+)['"]/g,
    ]
    for (const pattern of patterns) {
      let match = pattern.exec(source)
      while (match !== null) {
        const line = lineOf(source, match.index)
        add(match[1] ?? '', line, symbolAfter(line))
        match = pattern.exec(source)
      }
    }
  }
  if (file.language === 'py') {
    const lines = file.lines
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      if (/@\s*[\w.]*\.?command\s*\(/.test(line) || /@\s*click\.command\b/.test(line)) {
        const symbol = symbolAfter(index + 1)
        const explicit = /\bname\s*=\s*['"]([^'"]+)['"]/.exec(line)
        const name = explicit?.[1] ?? symbol?.replace(/_/g, '-') ?? ''
        add(name, index + 1, symbol)
      }
      const addParser = /\.add_parser\s*\(\s*['"]([^'"]+)['"]/.exec(line)
      if (addParser !== null) add(addParser[1] ?? '', index + 1, symbolAfter(index + 1))
    }
  }
  if (file.language === 'go') {
    const cobra = /\bUse\s*:\s*['"]([a-z][\w-]*)/g
    let match = cobra.exec(source)
    while (match !== null) {
      const line = lineOf(source, match.index)
      add(match[1] ?? '', line, symbolAfter(line))
      match = cobra.exec(source)
    }
  }
  return commands
}

function parseNavSignals(file: string, text: string): NavSignal[] {
  if (!file.toLowerCase().endsWith('.json')) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const lines = text.split('\n')
  const signals: NavSignal[] = []
  const seen = new Set<string>()
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry)
      return
    }
    if (value === null || typeof value !== 'object') return
    const record = value as Record<string, unknown>
    const href = typeof record.href === 'string' ? record.href : undefined
    const path = typeof record.path === 'string' ? record.path : undefined
    const target = href ?? (path?.startsWith('/') ? path : undefined)
    const labelRaw =
      typeof record.label === 'string'
        ? record.label
        : typeof record.title === 'string'
          ? record.title
          : typeof record.name === 'string'
            ? record.name
            : undefined
    if (target?.startsWith('/') && labelRaw !== undefined) {
      const key = `${target}|${labelRaw}`
      if (!seen.has(key)) {
        seen.add(key)
        const line = lineContaining(lines, target)
        signals.push({
          label: labelRaw,
          href: target,
          file,
          line,
          pointer: pointerOf(file, line),
        })
      }
    }
    for (const entry of Object.values(record)) walk(entry)
  }
  walk(parsed)
  return signals
}

interface ImportSpecEntry {
  spec: string
  line: number
  raw: string
  /** Go explicit import alias (`_`, `.` or identifier); null for an unaliased Go import. */
  alias?: string | null
}

/** Replace Go comments with spaces while preserving length and newlines for line numbering. */
function stripGoComments(text: string): string {
  const chars = text.split('')
  let index = 0
  let state: 'code' | 'string' | 'raw' | 'rune' = 'code'
  let quote = ''
  while (index < text.length) {
    const character = text[index] as string
    if (state === 'string' || state === 'rune') {
      if (character === '\\') {
        index += 2
        continue
      }
      if (character === quote) state = 'code'
      index += 1
      continue
    }
    if (state === 'raw') {
      if (character === '`') state = 'code'
      index += 1
      continue
    }
    if (character === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') {
        chars[index] = ' '
        index += 1
      }
      continue
    }
    if (character === '/' && text[index + 1] === '*') {
      chars[index] = ' '
      chars[index + 1] = ' '
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
        if (text[index] !== '\n') chars[index] = ' '
        index += 1
      }
      if (index < text.length) {
        chars[index] = ' '
        chars[index + 1] = ' '
        index += 2
      }
      continue
    }
    if (character === '"') {
      state = 'string'
      quote = '"'
      index += 1
      continue
    }
    if (character === '`') {
      state = 'raw'
      index += 1
      continue
    }
    if (character === "'") {
      state = 'rune'
      quote = "'"
      index += 1
      continue
    }
    index += 1
  }
  return chars.join('')
}

/** Blank Go comments and literal contents while preserving length and line numbers. */
function maskGoCode(text: string): string {
  const chars = text.split('')
  let index = 0
  let quote: '"' | "'" | '`' | null = null
  while (index < text.length) {
    const character = text[index] as string
    if (quote !== null) {
      if (quote !== '`' && character === '\\') {
        chars[index] = ' '
        if (index + 1 < text.length && text[index + 1] !== '\n') chars[index + 1] = ' '
        index += 2
        continue
      }
      if (character === quote) {
        chars[index] = ' '
        quote = null
        index += 1
        continue
      }
      if (character !== '\n') chars[index] = ' '
      index += 1
      continue
    }
    if (character === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') {
        chars[index] = ' '
        index += 1
      }
      continue
    }
    if (character === '/' && text[index + 1] === '*') {
      chars[index] = ' '
      chars[index + 1] = ' '
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
        if (text[index] !== '\n') chars[index] = ' '
        index += 1
      }
      if (index < text.length) {
        chars[index] = ' '
        chars[index + 1] = ' '
        index += 2
      }
      continue
    }
    if (character === '"' || character === "'" || character === '`') {
      chars[index] = ' '
      quote = character
      index += 1
      continue
    }
    index += 1
  }
  return chars.join('')
}

function importSpecsOf(file: SourceFile): ImportSpecEntry[] {
  const specs: ImportSpecEntry[] = []
  const add = (spec: string, line: number, raw: string, alias?: string | null) => {
    const trimmed = spec.trim()
    if (trimmed !== '') {
      specs.push({
        spec: trimmed,
        line,
        raw: raw.trim(),
        ...(alias === undefined ? {} : { alias }),
      })
    }
  }
  const source = file.text
  if (file.language === 'js' || file.language === 'vue' || file.language === 'svelte') {
    const patterns = [
      /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
      /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
      /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    ]
    for (const pattern of patterns) {
      let match = pattern.exec(source)
      while (match !== null) {
        add(match[1] ?? '', lineOf(source, match.index), match[0])
        match = pattern.exec(source)
      }
    }
  }
  if (file.language === 'py') {
    for (let index = 0; index < file.lines.length; index += 1) {
      const line = file.lines[index] ?? ''
      const fromMatch = /^\s*from\s+([.\w]+)\s+import\s+/.exec(line)
      if (fromMatch !== null) add(fromMatch[1] ?? '', index + 1, line)
      const importMatch = /^\s*import\s+([.\w]+)/.exec(line)
      if (importMatch !== null) add(importMatch[1] ?? '', index + 1, line)
    }
  }
  if (file.language === 'go') {
    const cleaned = stripGoComments(source)
    const block = /\bimport\s*\(([\s\S]*?)\)/g
    let match = block.exec(cleaned)
    while (match !== null) {
      const inner = match[1] ?? ''
      const innerStart = match.index + match[0].indexOf('(') + 1
      const specPattern = /(?:^|[;\n])\s*(?:([A-Za-z_]\w*|\.)\s+)?"([^"]+)"/g
      let spec = specPattern.exec(inner)
      while (spec !== null) {
        const quoteOffset = spec[0].indexOf('"')
        const absolute = innerStart + spec.index + quoteOffset
        add(spec[2] ?? '', lineOf(source, absolute), spec[0].trim(), spec[1] ?? null)
        spec = specPattern.exec(inner)
      }
      match = block.exec(cleaned)
    }
    const single = /\bimport\s+(?:([A-Za-z_]\w*|\.)\s+)?"([^"]+)"/g
    match = single.exec(cleaned)
    while (match !== null) {
      const quoteOffset = match[0].indexOf('"')
      add(
        match[2] ?? '',
        lineOf(source, match.index + quoteOffset),
        match[0].trim(),
        match[1] ?? null,
      )
      match = single.exec(cleaned)
    }
  }
  return specs
}

interface GoImportContext {
  modulePath: string | null
  filesByDir: ReadonlyMap<string, readonly string[]>
  symbolsByPath: ReadonlyMap<string, readonly SymbolInfo[]>
  textsByPath: ReadonlyMap<string, string>
}

interface ResolvedImports {
  local: Map<string, string[]>
  unresolved: Array<{ dep: UnresolvedDependency; line: number }>
}

const JS_RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte']

function resolveLocalFile(
  target: string,
  available: ReadonlySet<string>,
  language: Language,
): string | null {
  const normalized = posix.normalize(target).replace(/^\.\//, '')
  if (normalized.startsWith('..')) return null
  const candidates = [normalized]
  if (language === 'py') {
    candidates.push(`${normalized}.py`, `${normalized}/__init__.py`)
  } else if (language === 'go') {
    candidates.push(`${normalized}.go`)
  } else if (language === 'rb') {
    candidates.push(`${normalized}.rb`)
  } else {
    for (const ext of JS_RESOLVE_EXTENSIONS) {
      candidates.push(`${normalized}${ext}`, `${normalized}/index${ext}`)
    }
  }
  return candidates.find((candidate) => available.has(candidate)) ?? null
}

function goPackageSelection(
  file: SourceFile,
  alias: string | null,
  candidates: readonly string[],
  go: GoImportContext,
): string[] {
  if (alias === '_' || alias === '.') return [...candidates].sort()
  let packageName = alias
  if (packageName === null) {
    const first = candidates[0]
    const text = first === undefined ? '' : (go.textsByPath.get(first) ?? '')
    packageName = /^\s*package\s+([A-Za-z_]\w*)/m.exec(text)?.[1] ?? null
  }
  if (packageName === null) return []
  const referenced = new Set<string>()
  const referencePattern = new RegExp(`\\b${packageName}\\.([A-Za-z_]\\w*)`, 'g')
  const code = maskGoCode(file.text)
  let match = referencePattern.exec(code)
  while (match !== null) {
    if (match[1] !== undefined) referenced.add(match[1])
    match = referencePattern.exec(code)
  }
  if (referenced.size === 0) return []
  return candidates
    .filter((candidate) =>
      (go.symbolsByPath.get(candidate) ?? []).some((symbol) => referenced.has(symbol.name)),
    )
    .sort()
}

/**
 * Generic wiring fan-out bound for Go files. A file whose unqualified code
 * references declarations in four or more sibling files in the same package
 * is treated as wiring/aggregation only when it either references
 * declarations in at least four sibling files from distinct business anchors
 * and imports at least two local module packages, or is the only file in a
 * package directly under a layer directory (an aggregate contract or entry
 * module such as a unit-of-work or router package) and imports at least two
 * local module packages. Local
 * traversal then stops at that file so a capability does not inherit every
 * vertical the wiring assembles; ordinary support helpers, including a module
 * with several sibling references but one local import, keep their transitive
 * local dependencies. This is structural usage, not a hardcoded file-name
 * list.
 */
const GO_WIRING_SAME_PACKAGE_FILES = 4
const GO_WIRING_LOCAL_IMPORTS = 2

function goSamePackageDependencies(file: SourceFile, go: GoImportContext): string[] {
  const dir = posix.dirname(file.path)
  const siblings = (go.filesByDir.get(dir) ?? []).filter((candidate) => candidate !== file.path)
  if (siblings.length === 0) return []
  const tokens = new Set<string>()
  // Unqualified identifiers only: a selector such as errors.New or
  // usecase.ExpenseUseCase is not a same-package reference, and the blank
  // identifier never names a declaration.
  const tokenPattern = /(?<![.\w])([A-Za-z_]\w*)/g
  const code = maskGoCode(file.text)
  let match = tokenPattern.exec(code)
  while (match !== null) {
    if (match[1] !== undefined && match[1] !== '_') tokens.add(match[1])
    match = tokenPattern.exec(code)
  }
  const matched: string[] = []
  for (const sibling of siblings) {
    const shared = (go.symbolsByPath.get(sibling) ?? []).some(
      (symbol) => symbol.name !== '_' && tokens.has(symbol.name),
    )
    if (shared) matched.push(sibling)
  }
  return matched.sort()
}

function resolveImports(
  file: SourceFile,
  available: ReadonlySet<string>,
  go?: GoImportContext | undefined,
): ResolvedImports {
  const local = new Map<string, string[]>()
  const unresolved: ResolvedImports['unresolved'] = []
  const dir = posix.dirname(file.path)
  const specs = importSpecsOf(file)
  const goSiblings =
    file.language === 'go' && go !== undefined ? goSamePackageDependencies(file, go) : []
  const goModulePath = go?.modulePath ?? null
  const goLocalImportCount =
    file.language === 'go' && goModulePath !== null
      ? new Set(
          specs
            .map((entry) => entry.spec)
            .filter((spec) => spec === goModulePath || spec.startsWith(`${goModulePath}/`)),
        ).size
      : 0
  const stem = stripExtension(posix.basename(file.path)).toLowerCase()
  const parentDirName = posix.basename(dir).toLowerCase()
  const singleFileLayerAggregate =
    (go?.filesByDir.get(dir)?.length ?? 0) === 1 &&
    LAYER_DIRS.has(parentDirName) &&
    (ROLE_TOKENS.has(stem) || stem === parentDirName)
  const goWiringSiblingAnchors = new Set(goSiblings.map((sibling) => anchorOfPath(sibling)))
  const goWiring =
    goLocalImportCount >= GO_WIRING_LOCAL_IMPORTS &&
    ((goSiblings.length >= GO_WIRING_SAME_PACKAGE_FILES &&
      goWiringSiblingAnchors.size >= GO_WIRING_SAME_PACKAGE_FILES) ||
      singleFileLayerAggregate)
  for (const entry of specs) {
    const { spec, line, raw } = entry
    const evidence = pointerOf(file.path, line)
    if (file.language === 'py') {
      if (spec.startsWith('.')) {
        const dotCount = /^\.+/.exec(spec)?.[0].length ?? 0
        const rest = spec.slice(dotCount).replace(/\./g, '/')
        const baseSegments = segmentsOf(dir)
        const climb = Math.max(0, dotCount - 1)
        const base = baseSegments.slice(0, Math.max(0, baseSegments.length - climb)).join('/')
        const target = [base, rest].filter((part) => part !== '').join('/')
        const resolved = resolveLocalFile(target, available, 'py')
        if (resolved !== null) local.set(spec, [resolved])
        else {
          unresolved.push({
            line,
            dep: {
              ref: spec,
              kind: 'file',
              reason: `relative Python import ${spec} does not resolve to a file in the pinned source export`,
              evidence: [evidence],
            },
          })
        }
        continue
      }
      const asPath = spec.replace(/\./g, '/')
      const resolvedLocal = resolveLocalFile(asPath, available, 'py')
      if (resolvedLocal !== null) {
        local.set(spec, [resolvedLocal])
        continue
      }
      const first = segmentsOf(asPath)[0] ?? ''
      const localTop =
        available.has(first) || [...available].some((path) => path.startsWith(`${first}/`))
      if (localTop) {
        unresolved.push({
          line,
          dep: {
            ref: spec,
            kind: 'module',
            reason: `Python module ${spec} matches a local package name but no file resolves in the pinned source export`,
            evidence: [evidence],
          },
        })
      } else {
        unresolved.push({
          line,
          dep: {
            ref: spec,
            kind: 'package',
            reason: `external Python dependency ${spec} is not part of the pinned source export`,
            evidence: [evidence],
          },
        })
      }
      continue
    }
    if (file.language === 'go') {
      const modulePath = go?.modulePath ?? null
      const localSpec =
        modulePath !== null && (spec === modulePath || spec.startsWith(`${modulePath}/`))
      if (localSpec) {
        const targetDir =
          spec === modulePath ? '' : spec.slice(modulePath.length + 1).replace(/^\/+|\/+$/g, '')
        const candidates = go?.filesByDir.get(targetDir) ?? []
        if (candidates.length === 0) {
          unresolved.push({
            line,
            dep: {
              ref: spec,
              kind: 'module',
              reason: `Go package import ${spec} resolves to no source file in the pinned source export`,
              evidence: [evidence],
            },
          })
        } else if (!goWiring) {
          const selected =
            go === undefined
              ? [...candidates].sort()
              : goPackageSelection(file, entry.alias ?? null, candidates, go)
          local.set(spec, selected)
        }
        continue
      }
      unresolved.push({
        line,
        dep: {
          ref: spec,
          kind: 'package',
          reason: `external dependency ${spec} is not part of the pinned source export`,
          evidence: [evidence],
        },
      })
      continue
    }
    if (spec.startsWith('.') || spec.startsWith('/')) {
      const target = spec.startsWith('/') ? spec.slice(1) : posix.join(dir === '.' ? '' : dir, spec)
      const resolved = resolveLocalFile(target, available, file.language)
      if (resolved !== null) local.set(spec, [resolved])
      else {
        unresolved.push({
          line,
          dep: {
            ref: raw,
            kind: 'file',
            reason: `import ${spec} does not resolve to a file in the pinned source export`,
            evidence: [evidence],
          },
        })
      }
      continue
    }
    // Bare package specifier: an external dependency unless it names a local path.
    const firstSegment = spec.split('/')[0] ?? ''
    const localCandidate = resolveLocalFile(spec, available, file.language)
    if (localCandidate !== null) {
      local.set(spec, [localCandidate])
    } else if (firstSegment !== '' && available.has(firstSegment)) {
      unresolved.push({
        line,
        dep: {
          ref: raw,
          kind: 'module',
          reason: `import ${spec} names a local path that does not resolve in the pinned source export`,
          evidence: [evidence],
        },
      })
    } else {
      unresolved.push({
        line,
        dep: {
          ref: spec,
          kind: 'package',
          reason: `external dependency ${spec} is not part of the pinned source export`,
          evidence: [evidence],
        },
      })
    }
  }
  // Go files in one directory share a package, so symbols declared in a
  // sibling file are implicit dependencies (no import statement exists).
  // Wiring/aggregation files stop local traversal; ordinary initial and
  // support modules keep their local dependency edges.
  if (file.language === 'go' && go !== undefined && !goWiring) {
    for (const sibling of goSiblings) {
      local.set(`same-package:${sibling}`, [sibling])
    }
  }
  return { local, unresolved }
}

function baseEvidence(
  kind: DiscoveryEvidenceKind,
  file: string,
  line: number | undefined,
  symbol?: string,
): DiscoveryEvidence {
  return {
    kind,
    file,
    ...(line === undefined ? {} : { line }),
    ...(symbol === undefined ? {} : { symbol }),
    pointer: pointerOf(file, line),
  }
}

function roleEvidenceKind(role: DiscoveryUnitRole): DiscoveryEvidenceKind {
  if (role === 'route') return 'route'
  if (role === 'screen') return 'screen'
  if (role === 'command') return 'command'
  if (role === 'component') return 'component'
  if (role === 'entry') return 'entry'
  if (role === 'service') return 'service'
  if (role === 'handler') return 'handler'
  if (role === 'data') return 'data'
  return 'module'
}

function roleTier(role: DiscoveryUnitRole): 'tier0' | 'tier1' {
  return role === 'route' || role === 'screen' || role === 'command' ? 'tier0' : 'tier1'
}

function roleConfidence(role: DiscoveryUnitRole): number {
  if (role === 'route' || role === 'screen' || role === 'command') return 0.85
  if (role === 'entry') return 0.7
  if (role === 'module') return 0.55
  return 0.75
}

function titleOfAnchor(anchor: string): string {
  const words = anchor.split('-').filter((word) => word !== '')
  if (words.length === 0) return 'Unnamed capability'
  return words.map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`).join(' ')
}

function evidenceKey(evidence: DiscoveryEvidence): string {
  return `${evidence.file}|${evidence.line ?? 0}|${evidence.kind}|${evidence.symbol ?? ''}|${evidence.pointer}`
}

function uniqueEvidence(evidence: readonly DiscoveryEvidence[]): DiscoveryEvidence[] {
  const seen = new Map<string, DiscoveryEvidence>()
  for (const entry of evidence) {
    const key = evidenceKey(entry)
    if (!seen.has(key)) seen.set(key, entry)
  }
  return [...seen.values()].sort((a, b) => {
    const byFile = a.file.localeCompare(b.file)
    if (byFile !== 0) return byFile
    return (a.line ?? 0) - (b.line ?? 0) || a.kind.localeCompare(b.kind)
  })
}

function uniqueDeps(deps: readonly UnresolvedDependency[]): UnresolvedDependency[] {
  const seen = new Map<string, UnresolvedDependency>()
  for (const dep of deps) {
    const key = `${dep.ref}|${dep.kind}|${dep.reason}`
    if (!seen.has(key)) seen.set(key, dep)
  }
  return [...seen.values()].sort((a, b) => a.ref.localeCompare(b.ref))
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function attachNodeProvenance(
  evidence: readonly DiscoveryEvidence[],
  graphNodes: readonly Node[],
): DiscoveryEvidence[] {
  if (graphNodes.length === 0) return [...evidence]
  const fileNodes = new Map<string, string>()
  const symbolsByFile = new Map<string, Node[]>()
  for (const node of graphNodes) {
    if (node.file === undefined) continue
    if (node.kind === 'File') {
      const current = fileNodes.get(node.file)
      if (current === undefined || node.id < current) fileNodes.set(node.file, node.id)
    } else if (node.kind === 'Symbol' || node.kind === 'Module') {
      symbolsByFile.set(node.file, [...(symbolsByFile.get(node.file) ?? []), node])
    }
  }
  return evidence.map((entry) => {
    let nodeId = entry.nodeId
    if (entry.symbol !== undefined) {
      const match = (symbolsByFile.get(entry.file) ?? []).find((node) => {
        const label = node.label.replace(/\(\)$/, '')
        return label === entry.symbol || (entry.line !== undefined && node.line === entry.line)
      })
      if (match !== undefined) nodeId = match.id
    }
    if (nodeId === undefined) nodeId = fileNodes.get(entry.file)
    if (nodeId === undefined) {
      // Some substrates emit Module nodes without a File node for the same
      // path (a file whose body declares no extracted type is one example).
      // Keep grounded provenance on the file's real graph node so scope
      // items cite a node that exists for later criteria and mapping reads.
      nodeId = (symbolsByFile.get(entry.file) ?? [])
        .filter((node) => node.kind === 'Module')
        .map((node) => node.id)
        .sort()[0]
    }
    return nodeId === undefined ? entry : { ...entry, nodeId }
  })
}

function unsupportedExtensions(files: readonly string[]): string[] {
  const extensions = new Set<string>()
  for (const file of files) {
    const ext = extensionOf(file)
    if (ext !== '') extensions.add(ext)
  }
  return [...extensions].sort()
}

/**
 * Extensionless files (LICENSE, NOTICE, README, Makefile, dotfiles and
 * shebang scripts) and non-source asset/doc/metadata formats are ignored
 * rather than treated as unparseable source. Only source-language formats
 * this extractor does not parse remain extraction gaps.
 */
function isIgnoredNonSource(file: string): boolean {
  const ext = extensionOf(file)
  if (ext === '') return true
  return DOC_CONFIG_EXTENSIONS.has(ext) || NON_SOURCE_EXTENSIONS.has(ext)
}

export function extractStructuralCandidates(
  input: StructuralExtractionInput,
): StructuralExtractionResult {
  const allFiles = walkFiles(input.exportDir)
  const parsedFiles = new Map<string, SourceFile>()
  const unassignedFiles: DiscoveryExclusion[] = []
  const extractionGaps: DiscoveryExclusion[] = []
  const addExtractionGap = (ref: string, reason: string): void => {
    const entry = { ref, reason }
    if (!extractionGaps.some((gap) => gap.ref === ref)) extractionGaps.push(entry)
    if (!unassignedFiles.some((item) => item.ref === ref)) unassignedFiles.push(entry)
  }
  let unsupportedSourceCount = 0
  let docConfigCount = 0

  for (const file of allFiles) {
    const ext = extensionOf(file)
    const language = languageOfFile(file)
    if (language === null) {
      if (isIgnoredNonSource(file)) {
        docConfigCount += 1
      } else {
        unsupportedSourceCount += 1
        const format = ext === '' ? '(extensionless)' : ext
        addExtractionGap(
          file,
          `unsupported source format ${format}; the structural extractor cannot parse this file (extraction-unavailable)`,
        )
      }
      continue
    }
    const text = readTextFile(input.exportDir, file)
    if (text === null) {
      let oversized = false
      try {
        oversized = statSync(join(input.exportDir, ...file.split('/'))).size > MAX_FILE_BYTES
      } catch {
        oversized = false
      }
      addExtractionGap(
        file,
        oversized
          ? 'source file exceeds the structural extractor read limit (extraction-unavailable)'
          : 'source file is unreadable or binary text (extraction-unavailable)',
      )
      continue
    }
    parsedFiles.set(file, {
      path: file,
      text,
      lines: text.split('\n'),
      ext,
      language,
      isTest: isTestPath(file),
    })
  }

  // Navigation manifests are JSON files read without executing anything.
  const navSignals: NavSignal[] = []
  for (const file of allFiles) {
    if (!file.toLowerCase().endsWith('.json')) continue
    const text = readTextFile(input.exportDir, file)
    if (text === null) continue
    navSignals.push(...parseNavSignals(file, text))
  }

  const manifestEntries = new Set<string>()
  {
    const packageJsonText = readTextFile(input.exportDir, 'package.json')
    if (packageJsonText !== null) {
      try {
        const parsed = JSON.parse(packageJsonText) as { main?: unknown; bin?: unknown }
        const addPath = (value: unknown): void => {
          if (typeof value !== 'string') return
          const normalized = value.replace(/^\.\//, '').replace(/\\/g, '/')
          for (const candidate of parsedFiles.keys()) {
            if (candidate === normalized || candidate.endsWith(`/${normalized}`)) {
              manifestEntries.add(candidate)
            }
          }
        }
        addPath(parsed.main)
        addPath(parsed.bin)
        if (parsed.bin !== null && typeof parsed.bin === 'object') {
          for (const value of Object.values(parsed.bin as Record<string, unknown>)) addPath(value)
        }
      } catch {
        // A malformed package manifest contributes no entry points.
      }
    }
    for (const entry of ['pyproject.toml', 'setup.cfg']) {
      const text = readTextFile(input.exportDir, entry)
      if (text === null) continue
      const scriptLines = text.split('\n').filter((line) => /=\s*[\w.]+:[\w.]+/.test(line))
      for (const line of scriptLines) {
        const target = line.split('=')[1]?.split(':')[0]?.trim() ?? ''
        const normalized = target.replace(/\./g, '/')
        for (const candidate of parsedFiles.keys()) {
          if (candidate === normalized || candidate === `${normalized}.py`)
            manifestEntries.add(candidate)
        }
      }
    }
  }

  const tierOutcomesFrom = (
    tier: 'tier0' | 'tier1',
    outcome: 'genuinely-not-applicable' | 'extraction-unavailable',
    rationale: string,
    evidence: string[] = [],
  ): DiscoveryTierStatus => ({ tier, outcome, rationale, evidence })

  const emptyResult = (
    outcome: 'genuinely-not-applicable' | 'extraction-unavailable',
    rationale0: string,
    rationale1: string,
    evidence: string[] = [],
  ): StructuralExtractionResult => ({
    sourceRepo: input.sourceRepo,
    sourceCommit: input.sourceCommit,
    tierOutcomes: [
      tierOutcomesFrom('tier0', outcome, rationale0, evidence),
      tierOutcomesFrom('tier1', outcome, rationale1, evidence),
    ],
    candidates: [],
    supportUnits: [],
    unassignedFiles,
    extractionGaps,
    contradictions: [],
  })

  if (allFiles.length === 0) {
    return emptyResult(
      'genuinely-not-applicable',
      'The pinned source export contains no files, so Tier 0 capability grouping structurally does not apply.',
      'The pinned source export contains no files, so Tier 1 component architecture structurally does not apply.',
    )
  }
  if (parsedFiles.size === 0) {
    if (unsupportedSourceCount > 0) {
      const extensions = unsupportedExtensions(extractionGaps.map((gap) => gap.ref))
      const detail = extensions.length === 0 ? '' : ` (extensions: ${extensions.join(', ')})`
      return emptyResult(
        'extraction-unavailable',
        `Source files use formats this extractor cannot parse${detail}; Tier 0 capability evidence was not extracted.`,
        `Source files use formats this extractor cannot parse${detail}; Tier 1 component evidence was not extracted.`,
        extractionGaps.slice(0, 20).map((gap) => gap.ref),
      )
    }
    if (docConfigCount > 0) {
      return emptyResult(
        'genuinely-not-applicable',
        'The source export holds documentation or configuration only, with no application code, so Tier 0 capability grouping structurally does not apply.',
        'The source export holds documentation or configuration only, with no application code, so Tier 1 component architecture structurally does not apply.',
      )
    }
  }

  // Parse supported files (tests are kept for exclusions, never as units).
  const parsed: ParsedFile[] = []
  for (const file of parsedFiles.values()) {
    if (file.isTest) continue
    const symbols = extractSymbols(file)
    parsed.push({
      source: file,
      symbols,
      routes: parseRoutes(file, symbols),
      commands: parseCommands(file, symbols),
    })
  }

  const availableFiles = new Set(parsed.map((entry) => entry.source.path))
  const parsedByPath = new Map(parsed.map((entry) => [entry.source.path, entry]))
  const goFilesByDir = new Map<string, string[]>()
  const goSymbolsByPath = new Map<string, readonly SymbolInfo[]>()
  const goTextsByPath = new Map<string, string>()
  for (const entry of parsed) {
    if (entry.source.language !== 'go') continue
    const dir = posix.dirname(entry.source.path)
    goFilesByDir.set(dir, [...(goFilesByDir.get(dir) ?? []), entry.source.path])
    goSymbolsByPath.set(entry.source.path, goPackageSymbols(entry.source.text))
    goTextsByPath.set(entry.source.path, entry.source.text)
  }
  const goModText = readTextFile(input.exportDir, 'go.mod')
  const goModulePath =
    goModText === null ? null : (/^\s*module\s+(\S+)\s*$/m.exec(goModText)?.[1] ?? null)
  const goContext: GoImportContext = {
    modulePath: goModulePath,
    filesByDir: goFilesByDir,
    symbolsByPath: goSymbolsByPath,
    textsByPath: goTextsByPath,
  }
  for (const files of goFilesByDir.values()) files.sort()
  const seedsByAnchor = new Map<string, UnitSeed[]>()
  const seedFor = (
    file: string,
    anchor: string,
    role: DiscoveryUnitRole,
    title: string,
    evidence: DiscoveryEvidence[],
    entryPoints: string[],
    line?: number,
    symbols: string[] = [],
    confidence = roleConfidence(role),
    uncertainty: string[] = [],
  ): void => {
    const list = seedsByAnchor.get(anchor) ?? []
    list.push({
      file,
      anchor,
      role,
      title,
      ...(line === undefined ? {} : { line }),
      symbols,
      evidence,
      entryPoints,
      confidence,
      uncertainty,
    })
    seedsByAnchor.set(anchor, list)
  }

  const fileUnitAnchors = new Map<string, string[]>()
  const addFileAnchor = (file: string, anchor: string): void => {
    const list = fileUnitAnchors.get(file) ?? []
    if (!list.includes(anchor)) list.push(anchor)
    fileUnitAnchors.set(file, list)
  }

  for (const entry of parsed) {
    const file = entry.source
    const routeAnchors = new Map<string, RouteSignal[]>()
    for (const signal of entry.routes) {
      const anchor = routeAnchorOf(signal.path)
      const list = routeAnchors.get(anchor) ?? []
      list.push(signal)
      routeAnchors.set(anchor, list)
    }
    for (const [anchor, signals] of routeAnchors) {
      addFileAnchor(file.path, anchor)
      const role: DiscoveryUnitRole = roleOfPath(file.path) === 'screen' ? 'screen' : 'route'
      const evidence = signals.map((signal) =>
        baseEvidence(role === 'screen' ? 'screen' : 'route', file.path, signal.line, signal.symbol),
      )
      const entryPoints = signals.map((signal) =>
        signal.method === undefined ? signal.path : `${signal.method} ${signal.path}`,
      )
      seedFor(
        file.path,
        anchor,
        role,
        basename(file.path),
        evidence,
        entryPoints,
        signals[0]?.line,
        uniqueStrings(
          signals.flatMap((signal) => (signal.symbol === undefined ? [] : [signal.symbol])),
        ),
        0.85,
        anchor === 'root'
          ? ['entry point path has no domain segment, so it is grouped under root']
          : [],
      )
    }
    const commandAnchors = new Map<string, CommandSignal[]>()
    for (const signal of entry.commands) {
      const anchor = discoverySlug(signal.name.split(/\s+/)[0] ?? signal.name)
      const list = commandAnchors.get(anchor) ?? []
      list.push(signal)
      commandAnchors.set(anchor, list)
    }
    for (const [anchor, signals] of commandAnchors) {
      addFileAnchor(file.path, anchor)
      const evidence = signals.map((signal) =>
        baseEvidence('command', file.path, signal.line, signal.symbol),
      )
      const entryPoints = signals.map((signal) => `command:${signal.name}`)
      seedFor(
        file.path,
        anchor,
        'command',
        basename(file.path),
        evidence,
        entryPoints,
        signals[0]?.line,
        uniqueStrings(
          signals.flatMap((signal) => (signal.symbol === undefined ? [] : [signal.symbol])),
        ),
        0.85,
      )
    }
    const role = roleOfPath(file.path)
    const entryFile = isEntryFile(file.path, manifestEntries)
    if (routeAnchors.size === 0 && commandAnchors.size === 0) {
      if (role !== null) {
        const anchor = anchorOfPath(file.path)
        addFileAnchor(file.path, anchor)
        const evidence: DiscoveryEvidence[] = [
          baseEvidence(
            roleEvidenceKind(role),
            file.path,
            entry.symbols[0]?.line,
            entry.symbols[0]?.name,
          ),
        ]
        for (const symbol of entry.symbols.slice(1, 6)) {
          evidence.push(baseEvidence('module', file.path, symbol.line, symbol.name))
        }
        seedFor(
          file.path,
          anchor,
          role,
          basename(file.path),
          evidence,
          role === 'screen' ? [`screen:${file.path}`] : [],
          entry.symbols[0]?.line,
          entry.symbols.slice(0, 8).map((symbol) => symbol.name),
          roleConfidence(role),
          role === 'module' ? ['role inferred from file path'] : [],
        )
      } else if (entryFile) {
        const anchor = discoverySlug(stripExtension(basename(file.path)))
        addFileAnchor(file.path, anchor)
        const evidence: DiscoveryEvidence[] = [
          baseEvidence('entry', file.path, 1, entry.symbols[0]?.name),
        ]
        seedFor(
          file.path,
          anchor,
          'entry',
          basename(file.path),
          evidence,
          [`entry:${file.path}`],
          1,
          entry.symbols.slice(0, 8).map((symbol) => symbol.name),
          0.65,
          [
            'capability grouping comes from an entry point only; no route, screen or command was found',
          ],
        )
      }
    } else if (entryFile) {
      // An entry file also declares routes or commands; record its entry evidence on the unit.
      const anchors = [...routeAnchors.keys(), ...commandAnchors.keys()]
      for (const anchor of anchors) {
        const list = seedsByAnchor.get(anchor) ?? []
        for (const seed of list) {
          if (seed.file !== file.path) continue
          seed.evidence = [
            ...seed.evidence,
            baseEvidence('entry', file.path, 1, entry.symbols[0]?.name),
          ]
        }
      }
    }
  }

  // Navigation manifests contribute screen-level entry units.
  for (const signal of navSignals) {
    const anchor = routeAnchorOf(signal.href)
    const fileKey = signal.file
    addFileAnchor(fileKey, anchor)
    const evidence: DiscoveryEvidence[] = [
      baseEvidence('navigation', signal.file, signal.line, signal.label),
    ]
    seedFor(
      fileKey,
      anchor,
      'screen',
      signal.label,
      evidence,
      [`navigation:${signal.href}`],
      signal.line,
      [signal.label],
      0.75,
      ['entry point comes from a navigation manifest'],
    )
  }

  // Build file-level unit models: one unit per (file, anchor).
  interface UnitModel {
    seed: UnitSeed
    id: string
    dependsOn: string[]
    unresolved: UnresolvedDependency[]
    contradictions: Contradiction[]
  }

  const models: UnitModel[] = []
  const modelByFile = new Map<string, UnitModel[]>()
  const fileAnchors = new Map<string, string[]>()
  for (const [anchor, seeds] of seedsByAnchor) {
    for (const seed of seeds) {
      const anchorsForFile = fileAnchors.get(seed.file) ?? []
      if (!anchorsForFile.includes(anchor)) anchorsForFile.push(anchor)
      fileAnchors.set(seed.file, anchorsForFile)
    }
  }
  for (const [anchor, seeds] of seedsByAnchor) {
    for (const seed of seeds) {
      const multiAnchor = (fileAnchors.get(seed.file)?.length ?? 0) > 1
      const id = `${discoveryUnitId(input.sourceRepo, seed.file)}${multiAnchor ? `#${anchor}` : ''}`
      const model: UnitModel = {
        seed,
        id,
        dependsOn: [],
        unresolved: [],
        contradictions: [],
      }
      models.push(model)
      modelByFile.set(seed.file, [...(modelByFile.get(seed.file) ?? []), model])
    }
  }

  // Resolve imports and pull in reachable support modules.
  const supportByPath = new Map<string, UnitModel>()
  const fileUnresolved = new Map<string, UnresolvedDependency[]>()
  const resolveQueue = [...fileUnitAnchors.keys()]
  const resolvedFiles = new Set<string>()
  while (resolveQueue.length > 0) {
    const filePath = resolveQueue.shift() as string
    if (resolvedFiles.has(filePath)) continue
    resolvedFiles.add(filePath)
    const file = parsedFiles.get(filePath)
    if (file === undefined || file.isTest) continue
    const imports = resolveImports(file, availableFiles, goContext)
    const unresolved = imports.unresolved.map((entry) => entry.dep)
    fileUnresolved.set(
      filePath,
      uniqueDeps([...(fileUnresolved.get(filePath) ?? []), ...unresolved]),
    )
    for (const targets of imports.local.values()) {
      for (const targetFile of targets) {
        const targetIsInitial = fileUnitAnchors.has(targetFile)
        if (targetIsInitial) continue
        if (!supportByPath.has(targetFile)) {
          const parsedTarget = parsedByPath.get(targetFile)
          const role = roleOfPath(targetFile) ?? 'module'
          const anchor = discoverySlug('support')
          const symbols = parsedTarget?.symbols.slice(0, 8).map((symbol) => symbol.name) ?? []
          const evidence: DiscoveryEvidence[] = [
            baseEvidence('module', targetFile, parsedTarget?.symbols[0]?.line, symbols[0]),
          ]
          const id = discoveryUnitId(input.sourceRepo, targetFile)
          const model: UnitModel = {
            seed: {
              file: targetFile,
              anchor,
              role,
              title: basename(targetFile),
              ...(parsedTarget?.symbols[0]?.line === undefined
                ? {}
                : { line: parsedTarget.symbols[0].line }),
              symbols,
              evidence,
              entryPoints: [],
              confidence: 0.55,
              uncertainty: [
                'supporting module reached through imports rather than a direct capability signal',
              ],
            },
            id,
            dependsOn: [],
            unresolved: [],
            contradictions: [],
          }
          supportByPath.set(targetFile, model)
          resolveQueue.push(targetFile)
        }
      }
    }
  }

  // Attach dependency edges to file models (initial and support).
  const applyDeps = (filePath: string, targetModels: UnitModel[]): void => {
    const file = parsedFiles.get(filePath)
    if (file === undefined) return
    const imports = resolveImports(file, availableFiles, goContext)
    const targets = new Set<string>()
    for (const targetFiles of imports.local.values()) {
      for (const targetFile of targetFiles) targets.add(targetFile)
    }
    for (const targetFile of targets) {
      const targetModelsForFile: UnitModel[] = [
        ...(modelByFile.get(targetFile) ?? []),
        ...(supportByPath.get(targetFile) === undefined
          ? []
          : [supportByPath.get(targetFile) as UnitModel]),
      ]
      for (const target of targetModelsForFile) {
        if (target.seed.file === filePath) continue
        for (const model of targetModels) {
          if (model.id !== target.id && !model.dependsOn.includes(target.id)) {
            model.dependsOn.push(target.id)
          }
        }
      }
    }
    const unresolved = fileUnresolved.get(filePath) ?? []
    for (const model of targetModels) {
      model.unresolved = uniqueDeps([...model.unresolved, ...unresolved])
    }
  }
  for (const [filePath, fileModels] of modelByFile) applyDeps(filePath, fileModels)
  for (const [filePath, model] of supportByPath) applyDeps(filePath, [model])

  // Contradictions: the same route declared in more than one place.
  const routeGroups = new Map<string, Array<RouteSignal & { anchor: string }>>()
  const fileAnchorsForContradiction = new Map<string, Set<string>>()
  for (const entry of parsed) {
    for (const signal of entry.routes) {
      const key = `${signal.method ?? 'ANY'} ${signal.path}`
      const anchor = routeAnchorOf(signal.path)
      routeGroups.set(key, [...(routeGroups.get(key) ?? []), { ...signal, anchor }])
      const set = fileAnchorsForContradiction.get(signal.file) ?? new Set<string>()
      set.add(anchor)
      fileAnchorsForContradiction.set(signal.file, set)
    }
  }
  const contradictionsByAnchor = new Map<string, Contradiction[]>()
  const contradictionsByFile = new Map<string, Contradiction[]>()
  const allContradictions: Contradiction[] = []
  for (const [key, signals] of [...routeGroups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const distinct = new Set(
      signals.map((signal) => `${signal.file}:${signal.line}:${signal.symbol ?? ''}`),
    )
    if (distinct.size < 2) continue
    const [method = 'ANY', ...rest] = key.split(' ')
    const routePath = rest.join(' ')
    const contradiction: Contradiction = {
      id: `contradiction:route:${discoverySlug(method)}:${discoverySlug(routePath)}`,
      summary: `Route ${method} ${routePath} is declared in more than one place with different handlers`,
      claims: signals.map((signal) => ({
        source: 'structural',
        statement: `${signal.file}:${signal.line}${signal.symbol === undefined ? '' : ` (${signal.symbol})`}`,
        evidence: [signal.pointer],
      })),
      unresolved: true,
    }
    allContradictions.push(contradiction)
    for (const signal of signals) {
      const anchorList = contradictionsByAnchor.get(signal.anchor) ?? []
      if (!anchorList.some((item) => item.id === contradiction.id)) anchorList.push(contradiction)
      contradictionsByAnchor.set(signal.anchor, anchorList)
      const fileList = contradictionsByFile.get(signal.file) ?? []
      if (!fileList.some((item) => item.id === contradiction.id)) fileList.push(contradiction)
      contradictionsByFile.set(signal.file, fileList)
    }
  }

  // Build final units per anchor, then candidates.
  const finalUnit = (model: UnitModel): DiscoveryUnit => {
    const evidence = uniqueEvidence(
      attachNodeProvenance(model.seed.evidence, input.graphNodes ?? []),
    )
    const nodeId = evidence.find(
      (entry) => entry.kind === 'entry' || entry.nodeId !== undefined,
    )?.nodeId
    const contradictions = contradictionsByFile.get(model.seed.file) ?? []
    return {
      id: model.id,
      tier: roleTier(model.seed.role),
      role: model.seed.role,
      title: model.seed.title,
      file: model.seed.file,
      ...(model.seed.line === undefined ? {} : { line: model.seed.line }),
      symbols: model.seed.symbols,
      ...(nodeId === undefined ? {} : { nodeId }),
      structuralAnchor: model.seed.anchor,
      provenance: { methods: ['structural'], evidence },
      confidence: model.seed.confidence,
      uncertainty: uniqueStrings(model.seed.uncertainty),
      dependsOn: [...new Set(model.dependsOn)].sort(),
      unresolvedDependencies: uniqueDeps(model.unresolved),
      contradictions,
    }
  }

  const seedsByAnchorFinal = new Map<string, DiscoveryUnit[]>()
  for (const model of models) {
    const list = seedsByAnchorFinal.get(model.seed.anchor) ?? []
    list.push(finalUnit(model))
    seedsByAnchorFinal.set(model.seed.anchor, list)
  }

  const unassignedSupported = [...parsedFiles.keys()].filter(
    (file) =>
      (parsedByPath.has(file) || parsedFiles.get(file)?.isTest === true) &&
      !fileUnitAnchors.has(file) &&
      !supportByPath.has(file),
  )
  for (const file of unassignedSupported.sort()) {
    const isTest = isTestPath(file)
    unassignedFiles.push({
      ref: file,
      reason: isTest
        ? 'test file excluded from capability units'
        : 'not linked to any discovered capability entry, role or import',
    })
  }

  const candidates: StructuralCandidate[] = []
  for (const [anchor, units] of [...seedsByAnchorFinal.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const sortedUnits = [...units].sort((a, b) => a.id.localeCompare(b.id))
    const evidence = uniqueEvidence(sortedUnits.flatMap((unit) => unit.provenance.evidence))
    const entryPoints = uniqueStrings(
      seedsByAnchor.get(anchor)?.flatMap((seed) => seed.entryPoints) ?? [],
    ).sort()
    const contradictionMap = new Map<string, Contradiction>()
    for (const contradiction of [
      ...(contradictionsByAnchor.get(anchor) ?? []),
      ...sortedUnits.flatMap((unit) => unit.contradictions),
    ]) {
      if (!contradictionMap.has(contradiction.id))
        contradictionMap.set(contradiction.id, contradiction)
    }
    const contradictions = [...contradictionMap.values()].sort((a, b) => a.id.localeCompare(b.id))
    const unresolvedDependencies = uniqueDeps(
      sortedUnits.flatMap((unit) => unit.unresolvedDependencies),
    )
    const kinds = new Set(evidence.map((entry) => entry.kind))
    const contaminated = sortedUnits.some((unit) => unit.contradictions.length > 0)
    const avgConfidence =
      sortedUnits.reduce((sum, unit) => sum + unit.confidence, 0) / sortedUnits.length
    const bonus = kinds.size > 1 ? 0.05 : 0
    const rawConfidence =
      avgConfidence +
      bonus -
      (contradictions.length > 0 || contaminated ? 0.1 : 0) -
      (unresolvedDependencies.length > 0 ? 0.05 : 0)
    const confidence = Math.max(0.1, Math.min(0.95, Math.round(rawConfidence * 100) / 100))
    const uncertainty: string[] = []
    if (entryPoints.length === 0) {
      uncertainty.push(
        'no route, screen, command or navigation entry point identified; grouping comes from module structure',
      )
    }
    uncertainty.push(
      `name derived deterministically from structural anchor "${anchor}"; AI business naming not applied`,
    )
    if (contradictions.length > 0)
      uncertainty.push('contradictory structural evidence is recorded and unresolved')
    if (unresolvedDependencies.length > 0)
      uncertainty.push('some dependencies are unresolved in the pinned export')
    if (extractionGaps.length > 0) {
      const named = extractionGaps
        .slice(0, 3)
        .map((gap) => gap.ref)
        .join(', ')
      uncertainty.push(
        `extraction gap: ${extractionGaps.length} source file${extractionGaps.length === 1 ? '' : 's'} could not be parsed (${named}${extractionGaps.length > 3 ? ', ...' : ''}); tiers may be incomplete and complete conformance is blocked`,
      )
    }
    const excludedFiles = unassignedFiles
      .filter((entry) => entry.reason === 'test file excluded from capability units')
      .filter((entry) => anchorOfPath(entry.ref) === anchor)
    candidates.push({
      anchor,
      name: titleOfAnchor(anchor),
      description: `Structural capability candidate for ${titleOfAnchor(anchor).toLowerCase()}, assembled from deterministic routes, screens, commands or modules under the "${anchor}" anchor.`,
      entryPoints,
      units: sortedUnits,
      exclusions: excludedFiles,
      evidence,
      confidence,
      uncertainty: uniqueStrings(uncertainty),
      contradictions,
      unresolvedDependencies,
    })
  }

  const supportUnits = [...supportByPath.values()]
    .map(finalUnit)
    .sort((a, b) => a.id.localeCompare(b.id))

  const allUnits = [...candidates.flatMap((candidate) => candidate.units), ...supportUnits]
  const tier0Evidence = uniqueStrings(
    candidates.flatMap((candidate) => candidate.evidence.map((entry) => entry.pointer)),
  ).slice(0, 40)
  const tier1Units = allUnits.filter((unit) => unit.tier === 'tier1')
  const tier1Evidence = uniqueStrings(
    tier1Units.map((unit) => unit.provenance.evidence[0]?.pointer ?? unit.file),
  ).slice(0, 40)
  const gapReason =
    extractionGaps.length === 0
      ? undefined
      : `partial extraction: ${extractionGaps.length} source file${extractionGaps.length === 1 ? '' : 's'} could not be parsed (${extractionGaps
          .slice(0, 3)
          .map((gap) => gap.ref)
          .join(
            ', ',
          )}${extractionGaps.length > 3 ? ', ...' : ''}); extraction gaps block complete capability conformance`

  if (candidates.length === 0) {
    if (extractionGaps.length > 0) {
      const named = extractionGaps
        .slice(0, 5)
        .map((gap) => gap.ref)
        .join(', ')
      const more = extractionGaps.length > 5 ? ` and ${extractionGaps.length - 5} more` : ''
      const gapNote = `${extractionGaps.length} source file${extractionGaps.length === 1 ? '' : 's'} could not be parsed (${named}${more})`
      return {
        sourceRepo: input.sourceRepo,
        sourceCommit: input.sourceCommit,
        tierOutcomes: [
          tierOutcomesFrom(
            'tier0',
            'extraction-unavailable',
            `No Tier 0 capability candidates were found in the supported source files, and ${gapNote}; unparsed source may contain routes, screens or commands, so genuine inapplicability cannot be claimed.`,
            extractionGaps.slice(0, 20).map((gap) => gap.ref),
          ),
          tierOutcomesFrom(
            'tier1',
            'extraction-unavailable',
            `No Tier 1 component units were found in the supported source files, and ${gapNote}; unparsed source may contain components or layers, so genuine inapplicability cannot be claimed.`,
            extractionGaps.slice(0, 20).map((gap) => gap.ref),
          ),
        ],
        candidates: [],
        supportUnits,
        unassignedFiles,
        extractionGaps,
        contradictions: allContradictions,
      }
    }
    return {
      sourceRepo: input.sourceRepo,
      sourceCommit: input.sourceCommit,
      tierOutcomes: [
        tierOutcomesFrom(
          'tier0',
          'genuinely-not-applicable',
          'The source repository has no user-facing routes, screens, navigation entries, command handlers, use cases or data-facing modules, so Tier 0 capability grouping structurally does not apply.',
          unassignedFiles.slice(0, 10).map((entry) => entry.ref),
        ),
        tierOutcomesFrom(
          'tier1',
          'genuinely-not-applicable',
          'The source repository has no application entry points or component layers (UI, service, handler, data), so Tier 1 component architecture structurally does not apply.',
          unassignedFiles.slice(0, 10).map((entry) => entry.ref),
        ),
      ],
      candidates: [],
      supportUnits,
      unassignedFiles,
      extractionGaps,
      contradictions: allContradictions,
    }
  }

  const tier1Outcome: DiscoveryTierStatus =
    tier1Units.length > 0
      ? {
          tier: 'tier1',
          outcome: 'discovered',
          evidence: tier1Evidence,
          ...(gapReason === undefined ? {} : { rationale: gapReason }),
        }
      : extractionGaps.length > 0
        ? tierOutcomesFrom(
            'tier1',
            'extraction-unavailable',
            `No Tier 1 component units were extracted from the supported source files, and ${extractionGaps.length} source file${extractionGaps.length === 1 ? '' : 's'} could not be parsed (${extractionGaps
              .slice(0, 5)
              .map((gap) => gap.ref)
              .join(
                ', ',
              )}${extractionGaps.length > 5 ? ', ...' : ''}); unparsed source may contain component layers, so genuine inapplicability cannot be claimed.`,
            extractionGaps.slice(0, 20).map((gap) => gap.ref),
          )
        : tierOutcomesFrom(
            'tier1',
            'genuinely-not-applicable',
            'The extracted source exposes only user-facing route, screen or command units with no entry, component, service, handler or data modules, so Tier 1 component architecture structurally does not apply to this structural candidate set.',
            tier1Evidence,
          )
  return {
    sourceRepo: input.sourceRepo,
    sourceCommit: input.sourceCommit,
    tierOutcomes: [
      {
        tier: 'tier0',
        outcome: 'discovered',
        evidence: tier0Evidence,
        ...(gapReason === undefined ? {} : { rationale: gapReason }),
      },
      tier1Outcome,
    ],
    candidates,
    supportUnits,
    unassignedFiles,
    extractionGaps,
    contradictions: allContradictions,
  }
}

export { discoveryEvidenceKindSchema }
