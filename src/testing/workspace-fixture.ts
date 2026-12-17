import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

/** Identity for commits in throwaway repositories only; the product never commits. */
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Seam',
  GIT_AUTHOR_EMAIL: 'seam@example.com',
  GIT_COMMITTER_NAME: 'Seam',
  GIT_COMMITTER_EMAIL: 'seam@example.com',
}

export interface SeamOptions {
  substrate?: 'graphify' | 'graphify-ts'
  withStub?: boolean
  /** Put a stub `gh` on the PATH that answers with recorded pages. */
  withGhStub?: boolean
  /** Put the workspace and the stub directory under paths containing spaces. */
  spacedPaths?: boolean
  /** Files the throwaway source repository holds instead of the default fixture. */
  sourceFiles?: Record<string, string>
  /** Files the throwaway target repository holds instead of the default fixture. */
  targetFiles?: Record<string, string>
}

export interface Seam {
  root: string
  workspace: string
  source: string
  target: string
  stubDir: string
  callsFile: string
  env: NodeJS.ProcessEnv
  cleanup(): void
}

export interface StubCall {
  argv: string[]
  cwd: string
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...GIT_IDENTITY },
  }).trim()
}

/** Create a throwaway repository with one commit holding the given files. */
export function initRepo(path: string, files: Record<string, string>): void {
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

const STUB_SOURCE = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs')
const { basename, dirname, join, relative } = require('node:path')

const argv = process.argv.slice(2)
const log = process.env.ATLAS_STUB_LOG
if (log) appendFileSync(log, JSON.stringify({ argv, cwd: process.cwd() }) + '\\n')

function walk(dir, base) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full, base))
    else out.push(relative(base, full).split('\\\\').join('/'))
  }
  return out.sort()
}

function sanitize(value) {
  return value.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'root'
}

function graphFor(exportDir) {
  // ATLAS_STUB_SKIP omits matching paths, to test what a build does when an
  // extractor edge points at a node the substrate never produced.
  const skip = (process.env.ATLAS_STUB_SKIP || '').split(',').map((part) => part.trim()).filter(Boolean)
  const files = walk(exportDir, exportDir).filter((file) => !skip.some((part) => file.includes(part)))
  const nodes = []
  const edges = []
  for (const file of files) {
    const fileId = sanitize(file)
    const fileNode = { id: fileId, label: basename(file), file_type: 'code', source_file: file, source_location: 'L1', _origin: 'ast' }
    nodes.push(fileNode)
    const symbolId = fileId + '_symbol'
    nodes.push({ id: symbolId, label: basename(file) + ' symbol', file_type: 'code', source_file: file, source_location: 'L2', _callable: true, _origin: 'ast' })
    edges.push({ source: fileId, target: symbolId, relation: 'contains', confidence: 'EXTRACTED', source_file: file, source_location: 'L2', weight: 1 })
  }
  if (files.length >= 2) {
    edges.push({ source: sanitize(files[0]), target: sanitize(files[1]), relation: 'imports', confidence: 'EXTRACTED', source_file: files[0], source_location: 'L1', weight: 1 })
  }
  return { nodes, edges, hyperedges: [], input_tokens: 0, output_tokens: 0 }
}

const command = argv[0]
if (command === '--version') {
  console.log('graphify 9.9.9')
} else if (command === 'extract') {
  const exportDir = argv[1]
  const outIndex = argv.indexOf('--out')
  const outDir = outIndex === -1 ? process.cwd() : argv[outIndex + 1]
  const graph = graphFor(exportDir)
  mkdirSync(join(outDir, 'graphify-out'), { recursive: true })
  writeFileSync(join(outDir, 'graphify-out', 'graph.json'), JSON.stringify(graph, null, 2))
  console.log('wrote ' + graph.nodes.length + ' nodes')
} else if (command === 'merge-graphs') {
  const inputs = argv.slice(1, argv.indexOf('--out'))
  const out = argv[argv.indexOf('--out') + 1]
  const nodes = []
  const links = []
  const seen = new Set()
  for (const input of inputs) {
    const repo = basename(dirname(dirname(input)))
    const graph = JSON.parse(readFileSync(input, 'utf8'))
    const remap = new Map()
    for (const node of graph.nodes) {
      const local = node.local_id || node.id
      const id = repo + '::' + local
      remap.set(node.id, id)
      if (seen.has(id)) continue
      seen.add(id)
      nodes.push({ ...node, repo, local_id: local, id })
    }
    for (const edge of graph.edges || graph.links || []) {
      const source = remap.get(edge.source)
      const target = remap.get(edge.target)
      if (source && target) links.push({ ...edge, source, target })
    }
  }
  mkdirSync(dirname(out), { recursive: true })
  const payload = process.env.ATLAS_STUB_BAD_MERGE
    ? { nodes: 'not an array' }
    : { directed: false, multigraph: false, graph: {}, nodes, links }
  writeFileSync(out, JSON.stringify(payload, null, 2))
  console.log('merged ' + inputs.length + ' graphs -> ' + nodes.length + ' nodes, ' + links.length + ' edges')
} else if (command === 'generate') {
  const exportDir = argv[1]
  const graph = graphFor(exportDir)
  mkdirSync(join(process.cwd(), 'graphify-out'), { recursive: true })
  writeFileSync(join(process.cwd(), 'graphify-out', 'graph.json'), JSON.stringify(graph, null, 2))
  console.log('wrote ' + graph.nodes.length + ' nodes')
} else {
  console.error('stub: unknown command ' + command)
  process.exit(1)
}
`

/**
 * A stub `gh` that records its argv and answers with recorded pages. The test
 * configures it through the environment: ATLAS_GH_FIRST_PAGE (a JSON file),
 * ATLAS_GH_SECOND_PAGE and ATLAS_GH_THIRD_PAGE (pages 2 and 3 and later),
 * ATLAS_GH_SINCE_PAGE (page 1 when the request carries `since`),
 * ATLAS_GH_ETAG (the ETag header), ATLAS_GH_304 ('1' answers 304 to a
 * conditional request, as real gh does with exit code 1), ATLAS_GH_FAIL
 * ('auth' or 'page') and ATLAS_GH_FAIL_PAGE (fail on that page number).
 */
const GH_STUB_SOURCE = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs')

const argv = process.argv.slice(2)
const log = process.env.ATLAS_STUB_LOG
if (log) appendFileSync(log, JSON.stringify({ argv, cwd: process.cwd() }) + '\\n')

const endpoint = argv.find((arg) => arg.startsWith('repos/')) || ''
const include = argv.includes('--include')
const since = /[?&]since=/.test(endpoint)
const conditional = argv.some((arg) => arg.startsWith('If-None-Match:'))
const etag = process.env.ATLAS_GH_ETAG || null
const pageMatch = /[?&]page=(\\d+)/.exec(endpoint)
const page = pageMatch ? Number(pageMatch[1]) : 1

const fail = process.env.ATLAS_GH_FAIL
if (fail === 'auth') {
  console.error('gh: HTTP 401: Bad credentials (https://api.github.com)')
  process.exit(1)
}
if (fail === 'page' || process.env.ATLAS_GH_FAIL_PAGE === String(page)) {
  console.error('gh: HTTP 500: Internal Server Error')
  process.exit(1)
}

if (include) {
  if (process.env.ATLAS_GH_304 === '1' && conditional) {
    // Real gh prints the headers but treats 304 as an HTTP error: exit 1.
    console.log('HTTP/2.0 304 Not Modified')
    if (etag) console.log('Etag: ' + etag)
    console.log('')
    console.error('gh: HTTP 304')
    process.exit(1)
  }
  console.log('HTTP/2.0 200 OK')
  if (etag) console.log('Etag: ' + etag)
  console.log('Content-Type: application/json; charset=utf-8')
  console.log('')
}

const pageFile =
  page === 1
    ? since
      ? process.env.ATLAS_GH_SINCE_PAGE || process.env.ATLAS_GH_FIRST_PAGE
      : process.env.ATLAS_GH_FIRST_PAGE
    : page === 2
      ? process.env.ATLAS_GH_SECOND_PAGE
      : process.env.ATLAS_GH_THIRD_PAGE
if (!pageFile) {
  console.error('gh stub: no fixture configured')
  process.exit(1)
}
process.stdout.write(readFileSync(pageFile, 'utf8'))
`

export function writeStub(stubDir: string, name: 'graphify' | 'graphify-ts' | 'gh'): void {
  const script = name === 'gh' ? 'gh-stub.js' : 'stub.js'
  const source = name === 'gh' ? GH_STUB_SOURCE : STUB_SOURCE
  writeFileSync(join(stubDir, script), source)
  if (process.platform === 'win32') {
    // A cmd shim, so the tests exercise PATHEXT resolution on Windows.
    writeFileSync(join(stubDir, `${name}.cmd`), `@node "%~dp0${script}" %*\r\n`)
  } else {
    const file = join(stubDir, name)
    writeFileSync(file, `#!/bin/sh\nexec node "$(dirname "$0")/${script}" "$@"\n`)
    chmodSync(file, 0o755)
  }
}

/**
 * A temporary workspace beside two throwaway git repositories (named as the
 * build contract names them) and, unless disabled, a stub substrate tool on
 * the PATH that records its argv and writes a canned graph.
 */
export function createSeam(options: SeamOptions = {}): Seam {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-seam-'))
  const workspace = join(root, options.spacedPaths ? 'work space' : 'workspace')
  const source = join(root, 'agent-desk')
  const target = join(root, 'nexuus-bot')
  const stubDir = join(root, options.spacedPaths ? 'bin dir with spaces' : 'bin')
  const callsFile = join(root, 'calls.jsonl')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(stubDir, { recursive: true })
  initRepo(
    source,
    options.sourceFiles ?? {
      'src/app.py': 'def hello(name):\n    return "hi " + name\n',
      'src/util.py': 'def add(a, b):\n    return a + b\n',
    },
  )
  initRepo(
    target,
    options.targetFiles ?? {
      'src/app.ts': `export function hello(name: string): string {\n  return \`hi \${name}\`\n}\n`,
      'src/route.ts': 'export function route(path: string): string {\n  return path\n}\n',
    },
  )
  if (options.withStub !== false) writeStub(stubDir, options.substrate ?? 'graphify')
  if (options.withGhStub === true) writeStub(stubDir, 'gh')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...GIT_IDENTITY,
    PATH: `${stubDir}${delimiter}${process.env.PATH ?? ''}`,
    ATLAS_STUB_LOG: callsFile,
  }
  return {
    root,
    workspace,
    source,
    target,
    stubDir,
    callsFile,
    env,
    // Windows briefly holds database files after a close; retry the delete.
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}
