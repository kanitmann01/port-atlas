import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it } from 'vitest'
import { deriveBoardState } from '../core/board/derive.ts'
import { approveProofException, confirmItemDone, recordAgentReturn } from '../core/board/store.ts'
import { loadWorkView } from '../core/board/view.ts'
import {
  addChecklistEntry,
  findChecklistEntry,
  loadChecklistView,
} from '../core/checklist/store.ts'
import {
  approveCriteria,
  attachAdvisorNotes,
  convertAdvisorNote,
  saveCriteriaDraft,
} from '../core/criteria/store.ts'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { assignQueuedItem, enqueueItem, previewHandOff } from '../core/queue/store.ts'
import { findPortItem, savePortItem } from '../core/registry/items.ts'
import { deriveStatus } from '../core/status/engine.ts'
import { REGISTRY_DIR } from '../core/workspace/config.ts'
import { createAtlasMcpServer } from '../mcp/server.ts'
import type { ProofRecord } from '../shared/contracts.ts'
import {
  advisorAnswerSchema,
  advisorInstruction,
  buildAdvisorProposal,
  planAdvisorSlice,
} from '../swarm/advisor.ts'
import { verifiedProofFixture } from '../testing/acceptance-fixture.ts'
import {
  createSeam,
  git,
  openSeamStore,
  parseJson,
  runAsProcess,
  runInProcess,
  type Seam,
} from './seam.test-utils.ts'

const REGISTERED_FIXTURE = fileURLToPath(
  new URL('../../test/fixtures/target-registry/registered', import.meta.url),
)

const SOURCE_NAME = 'legacy-app'
const TARGET_NAME = 'shiny-app'
const ITEM_ID = 'F-001'
const AGENT = 'stub-agent'
const OWNER = 'owner'
const ISO = '2026-12-13T00:00:00.000Z'
const NOW = () => new Date(ISO)
const PROOF_EVIDENCE = 'inbox behaviour check output (stub port)'

const CAP_INBOX = `${SOURCE_NAME}:Capability/inbox`
const CAP_INBOX_LIST = `${SOURCE_NAME}:Capability/inbox/list`
const SCREEN_INBOX_LIST = `${SOURCE_NAME}:Screen/inbox-list`
const ACTION_LIST_INBOX = `${SOURCE_NAME}:Action/list_inbox`
const TARGET_SCREEN_DESK = `${TARGET_NAME}:Screen/desk`
const TARGET_CHANNEL = `${TARGET_NAME}:IpcChannel/brief:get`
const TARGET_IPC_FILE = `${TARGET_NAME}:File/src/main/ipc.ts`
const TARGET_TABLE = `${TARGET_NAME}:DbTable/briefs`
const FETCH_INBOX = `${SOURCE_NAME}:Symbol/fetch_inbox`
const RENDER_INBOX = `${SOURCE_NAME}:Symbol/render_inbox`
const INBOX_STORE = `${SOURCE_NAME}:Module/InboxStore`
const BASE_STORE = `${SOURCE_NAME}:Module/BaseStore`
const TITLE_POINT = `${SOURCE_NAME}:DataPoint/fetch_inbox__title`
const TARGET_TITLE_POINT = `${TARGET_NAME}:DataPoint/fetchInbox__title`
const TARGET_FETCH = `${TARGET_NAME}:Symbol/fetchInbox`
const TARGET_CAP_INBOX = `${TARGET_NAME}:Capability/inbox`

const FUNCTIONS_PY =
  'def fetch_inbox(raw):\n    title = clean(raw)\n    return render_inbox(title)\n\ndef render_inbox():\n    return "ok"\n'

const ROUTES_PY = `from dataclasses import dataclass


@dataclass(frozen=True)
class Route:
    method: str
    path: str
    handler: str
    prefix: bool = False
    arg: str = "none"
    suffix: str = ""


GET_ROUTES = (
    Route("GET", "/inbox/list", "list_inbox"),
)
`

const EXCEPTION_DIFFERENCE = 'fetchInbox trims the saved title before rendering'
const EXCEPTION_SOURCE_BEHAVIOUR = 'fetch_inbox hands the cleaned title to render_inbox untrimmed'

/**
 * A substrate stub with the same CLI contract as the shared seam stub, plus
 * deterministic code-connection facts keyed by file name (the tier-maps
 * fixture pattern): a calls edge between two functions in functions.py, an
 * inherits edge between two classes in classes.py, and the target-side
 * fetchInbox function in feed.ts.
 */
const JOURNEY_STUB_SOURCE = `#!/usr/bin/env node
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
  const files = walk(exportDir, exportDir)
  const nodes = []
  const edges = []
  for (const file of files) {
    const fileId = sanitize(file)
    nodes.push({ id: fileId, label: basename(file), file_type: 'code', source_file: file, source_location: 'L1', _origin: 'ast' })
    const symbolId = fileId + '_symbol'
    nodes.push({ id: symbolId, label: basename(file) + ' symbol', file_type: 'code', source_file: file, source_location: 'L2', _callable: true, _origin: 'ast' })
    edges.push({ source: fileId, target: symbolId, relation: 'contains', confidence: 'EXTRACTED', source_file: file, source_location: 'L2', weight: 1 })
    if (file.endsWith('functions.py')) {
      nodes.push({ id: 'fetch_inbox', label: 'fetch_inbox()', file_type: 'code', source_file: file, source_location: 'L1', _callable: true, _origin: 'ast' })
      nodes.push({ id: 'render_inbox', label: 'render_inbox()', file_type: 'code', source_file: file, source_location: 'L5', _callable: true, _origin: 'ast' })
      edges.push({ source: 'fetch_inbox', target: 'render_inbox', relation: 'calls', confidence: 'EXTRACTED', source_file: file, source_location: 'L3', weight: 1 })
    }
    if (file.endsWith('feed.ts')) {
      nodes.push({ id: 'fetchInbox', label: 'fetchInbox()', file_type: 'code', source_file: file, source_location: 'L1', _callable: true, _origin: 'ast' })
    }
    if (file.endsWith('classes.py')) {
      nodes.push({ id: 'InboxStore', label: 'InboxStore', file_type: 'code', source_file: file, source_location: 'L1', _origin: 'ast' })
      nodes.push({ id: 'BaseStore', label: 'BaseStore', file_type: 'code', source_file: file, source_location: 'L9', _origin: 'ast' })
      edges.push({ source: 'InboxStore', target: 'BaseStore', relation: 'inherits', confidence: 'EXTRACTED', source_file: file, source_location: 'L1', weight: 1 })
    }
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
  writeFileSync(out, JSON.stringify({ directed: false, multigraph: false, graph: {}, nodes, links }, null, 2))
} else if (command === 'generate') {
  const exportDir = argv[1]
  const graph = graphFor(exportDir)
  mkdirSync(join(process.cwd(), 'graphify-out'), { recursive: true })
  writeFileSync(join(process.cwd(), 'graphify-out', 'graph.json'), JSON.stringify(graph, null, 2))
} else {
  console.error('stub: unknown command ' + command)
  process.exit(1)
}
`

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

/**
 * One journey step: a failure stops the journey at once with a coded error
 * naming the step, keeping the underlying code so the refusal stays
 * machine-readable.
 */
async function step<T>(name: string, run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof AtlasError) {
      throw new AtlasError({
        code: error.code,
        message: `Journey step "${name}" failed: ${error.message}`,
        why: `step "${name}" stopped the journey (${error.code}): ${error.why ?? error.message}`,
        fix: error.fix ?? 'Fix the named step, then rerun the journey',
        preserved: error.preserved ?? 'nothing from later steps was done',
      })
    }
    throw new AtlasError({
      code: 'ATLAS_JOURNEY_STEP_FAILED',
      message: `Journey step "${name}" failed: ${error instanceof Error ? error.message : String(error)}`,
      why: `step "${name}" threw outside the atlas error anatomy`,
      fix: 'Fix the named step, then rerun the journey',
      preserved: 'nothing from later steps was done',
    })
  }
}

function copyTree(from: string, to: string): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) {
      mkdirSync(target, { recursive: true })
      copyTree(source, target)
    } else {
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(source, target)
    }
  }
}

function writeRepoFiles(repo: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const path = join(repo, ...name.split('/'))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'journey fixture')
}

function snapshotTree(repo: string): Map<string, string> {
  const snapshot = new Map<string, string>()
  const walk = (dir: string, base: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path, base)
      else
        snapshot.set(
          path
            .slice(base.length + 1)
            .split('\\')
            .join('/'),
          readFileSync(path, 'utf8'),
        )
    }
  }
  walk(repo, repo)
  return snapshot
}

function expectSourceUntouched(s: Seam, before: Map<string, string>): void {
  expect(git(s.source, 'status', '--porcelain')).toBe('')
  expect(snapshotTree(s.source)).toEqual(before)
}

function expectTargetOnlyPortLanded(s: Seam, before: Map<string, string>): void {
  expect(git(s.target, 'status', '--porcelain')).toBe('?? src/inbox.ts')
  const after = snapshotTree(s.target)
  expect(after.get('src/inbox.ts')).toContain('fetchInbox')
  for (const [name, content] of before) {
    expect(after.get(name), name).toBe(content)
  }
  expect([...after.keys()].sort()).toEqual([...before.keys(), 'src/inbox.ts'].sort())
}

interface JourneyContext {
  registryDir: string
  sourceBefore: Map<string, string>
  targetBefore: Map<string, string>
  criteriaRevision: number
  entryId: string
}

/**
 * The shared journey up to the agent return: init and build a renamed
 * throwaway pair from pinned commits, assert the Tier 0 to 3 maps for the
 * fixture feature, register the item, draft criteria, run the scoped
 * advisor pass with a stub answer, disposition its note, owner-approve the
 * criteria, link a checklist entry, queue, preview, assign to the stub
 * agent, land the stub port in the throwaway target, and record the
 * agent return (deliberately smuggling owner approval fields, which the
 * return path must strip). With `failingCheck` the returned behaviour
 * check is recorded as failed instead of passed. With `asProcess` the CLI
 * runs as a real node process (the main journey); without it the same
 * command runs in process (the negative branch, to keep the suite fast).
 */
async function runJourneyToReturn(
  s: Seam,
  options: { failingCheck: boolean; asProcess: boolean },
): Promise<JourneyContext> {
  const cli = (args: string[]) =>
    options.asProcess ? runAsProcess(s, args) : runInProcess(s, args)
  writeFileSync(join(s.stubDir, 'stub.js'), JOURNEY_STUB_SOURCE)
  writeRepoFiles(s.source, {
    'src/app/server/static/navigation.json': JSON.stringify([
      { href: '/', label: 'Dashboard' },
      { href: '/inbox', label: 'Inbox' },
      { href: '/inbox/list', label: 'Inbox list' },
    ]),
    'src/app/server/routes.py': ROUTES_PY,
    'src/functions.py': FUNCTIONS_PY,
    'src/classes.py': 'class BaseStore:\n    pass\n\n\nclass InboxStore(BaseStore):\n    pass\n',
  })
  copyTree(REGISTERED_FIXTURE, s.target)
  const ipcPath = join(s.target, 'src/main/ipc.ts')
  writeFileSync(
    ipcPath,
    `${readFileSync(ipcPath, 'utf8')}\nexport const briefs = sqliteTable('briefs', { id: text('id') })\n`,
  )
  writeRepoFiles(s.target, {
    'src/feed.ts':
      'export function fetchInbox(raw: string) {\n  const title = clean(raw);\n  const extra = raw.trim();\n  return renderInbox(title);\n}\n',
  })
  const sourceBefore = snapshotTree(s.source)
  const targetBefore = snapshotTree(s.target)
  const registryDir = join(s.workspace, REGISTRY_DIR)

  await step('init renamed throwaway pair', async () => {
    const init = await cli([
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--source-name',
      SOURCE_NAME,
      '--target-name',
      TARGET_NAME,
      '--owner',
      'acme',
      '--json',
    ])
    expect(init.code, init.stderr).toBe(0)
    const payload = parseJson<{
      repositories: Array<{ name: string; role: string }>
    }>(init)
    expect(payload.repositories.map((item) => [item.role, item.name])).toEqual([
      ['source', SOURCE_NAME],
      ['target', TARGET_NAME],
    ])
  })

  await step('build from pinned commits', async () => {
    const build = await cli(['build', '--json'])
    expect(build.code, build.stderr).toBe(0)
    const built = parseJson<{
      nodes: number
      repositories: Array<{ name: string; role: string; commit: string }>
    }>(build)
    expect(built.nodes).toBeGreaterThan(0)
    expect(built.repositories.map((item) => [item.role, item.name, item.commit])).toEqual([
      ['source', SOURCE_NAME, git(s.source, 'rev-parse', 'HEAD')],
      ['target', TARGET_NAME, git(s.target, 'rev-parse', 'HEAD')],
    ])
  })

  await step('assert tier maps', () => {
    const store = openSeamStore(s)
    try {
      const all = store.listNodes({ limit: 10000 }).nodes
      const byId = new Map(all.map((node) => [node.id, node]))
      const edgesOf = (id: string) => [
        ...store.getEdgesOf(id, 'out'),
        ...store.getEdgesOf(id, 'in'),
      ]
      const hasEdge = (from: string, to: string, relation: string) =>
        edgesOf(from).some(
          (edge) => edge.source === from && edge.target === to && edge.relation === relation,
        )

      // Tier 0: the inbox capability section and its list subsection.
      expect(byId.get(CAP_INBOX)?.kind).toBe('Capability')
      expect(byId.get(CAP_INBOX_LIST)?.kind).toBe('Capability')
      expect(hasEdge(CAP_INBOX_LIST, SCREEN_INBOX_LIST, 'contains')).toBe(true)
      expect(hasEdge(CAP_INBOX, TARGET_CAP_INBOX, 'ports_to')).toBe(true)

      // Tier 1: front end to back end (screen triggers action), and the
      // target screen invoking its channel with the table in its file.
      expect(hasEdge(SCREEN_INBOX_LIST, ACTION_LIST_INBOX, 'triggers')).toBe(true)
      expect(hasEdge(TARGET_SCREEN_DESK, TARGET_CHANNEL, 'invokes')).toBe(true)
      expect(hasEdge(TARGET_IPC_FILE, TARGET_TABLE, 'contains')).toBe(true)

      // Tier 2: the function-to-function call and the class inheritance.
      expect(byId.get(FETCH_INBOX)?.props.tier2Kind).toBe('function')
      expect(hasEdge(FETCH_INBOX, RENDER_INBOX, 'calls')).toBe(true)
      expect(byId.get(INBOX_STORE)?.props.tier2Kind).toBe('class')
      expect(byId.get(BASE_STORE)?.props.tier2Kind).toBe('class')
      expect(hasEdge(INBOX_STORE, BASE_STORE, 'inherits')).toBe(true)
      expect(byId.get(TARGET_FETCH)?.props.tier2Kind).toBe('function')

      // Tier 3: the title data point inside fetch_inbox, matched to its
      // target counterpart in fetchInbox.
      const titlePoint = byId.get(TITLE_POINT)
      expect(titlePoint?.kind).toBe('DataPoint')
      expect(titlePoint?.props).toMatchObject({
        tier: 'tier3',
        origin: 'assignment',
        matchStatus: 'matched',
      })
      expect(titlePoint?.props.transformations).toEqual(['clean(raw)'])
      expect(hasEdge(FETCH_INBOX, TITLE_POINT, 'contains')).toBe(true)
      expect(hasEdge(TITLE_POINT, TARGET_TITLE_POINT, 'ports_to')).toBe(true)
    } finally {
      store.close()
    }
  })

  await step('register item', () => {
    savePortItem(registryDir, {
      schemaVersion: 1,
      id: ITEM_ID,
      title: 'Inbox list',
      area: 'Inbox',
      parity: 'none',
      sourceNodeIds: [FETCH_INBOX, CAP_INBOX_LIST, TITLE_POINT],
      links: [],
      tickets: [],
    })
    expect(findPortItem(registryDir, ITEM_ID)?.title).toBe('Inbox list')
  })

  const criteriaRevision = await step('criteria gate', () => {
    const drafted = saveCriteriaDraft({
      registryDir,
      itemId: ITEM_ID,
      expectedRevision: 0,
      now: NOW,
      entries: [
        {
          id: 'inbox-fetch-behaviour',
          tier: 'tier2',
          currentBehaviour:
            'fetch_inbox cleans the raw input and hands the cleaned title to render_inbox',
          expectedBehaviour:
            'fetchInbox cleans the raw input and hands the cleaned title to renderInbox',
          evidence: [FETCH_INBOX, RENDER_INBOX],
        },
        {
          id: 'inbox-title-data-point',
          tier: 'tier3',
          currentBehaviour: 'the title data point is the clean(raw) result inside fetch_inbox',
          expectedBehaviour: 'the title data point is the clean(raw) result inside fetchInbox',
          evidence: [TITLE_POINT],
        },
      ],
    })
    expect(drafted.criteria?.revision).toBe(1)

    // Advisor pass scoped to the one module, answered by a stub: risk
    // notes only, nothing edited. The returned proposal carries the note.
    const scope = { itemId: ITEM_ID, module: 'functions.py' }
    expect(advisorInstruction(scope)).toContain('functions.py')
    const slice = planAdvisorSlice({
      sourceRepository: SOURCE_NAME,
      module: scope.module,
      nodeIds: [FETCH_INBOX],
      files: [{ path: 'src/functions.py', text: FUNCTIONS_PY }],
    })
    const proposal = buildAdvisorProposal({
      id: 'journey-advisor-1',
      runId: 'journey-run-1',
      slice,
      answer: advisorAnswerSchema.parse({
        notes: [
          {
            id: 'advisor-note-1',
            text: 'Keep an eye on render_inbox neighbours: cleaning changes ripple to every view',
            evidence: ['src/functions.py'],
          },
        ],
      }),
      scope,
      createdAt: ISO,
    })

    const attached = attachAdvisorNotes({
      registryDir,
      itemId: ITEM_ID,
      expectedRevision: 1,
      now: NOW,
      notes: proposal.notes,
    })
    expect(attached.criteria?.revision).toBe(2)
    expect(attached.criteria?.advisorNotes.map((note) => note.id)).toEqual(['advisor-note-1'])

    // The gate refuses approval while the note is undisposed.
    expect(() =>
      approveCriteria({
        registryDir,
        itemId: ITEM_ID,
        expectedRevision: 2,
        now: NOW,
        by: OWNER,
      }),
    ).toThrowError(expect.objectContaining({ code: ATLAS_CODES.criteriaGateBlocked }))

    const converted = convertAdvisorNote({
      registryDir,
      itemId: ITEM_ID,
      expectedRevision: 2,
      now: NOW,
      by: OWNER,
      noteId: 'advisor-note-1',
      newCriterion: {
        id: 'advisor-clean-check',
        tier: 'tier3',
        currentBehaviour: 'render_inbox shows only the cleaned title, never the raw input',
        expectedBehaviour: 'renderInbox shows only the cleaned title, never the raw input',
        evidence: ['src/functions.py'],
      },
    })
    expect(converted.criteria?.revision).toBe(3)
    expect(converted.criteria?.advisorNotes[0]?.disposition).toMatchObject({
      kind: 'converted',
      criterionId: 'advisor-clean-check',
      by: OWNER,
    })

    const approved = approveCriteria({
      registryDir,
      itemId: ITEM_ID,
      expectedRevision: 3,
      now: NOW,
      by: OWNER,
    })
    expect(approved.criteria?.approval).toMatchObject({ revision: 3, by: OWNER })
    return 3
  })

  const entry = await step('link checklist entry', () =>
    addChecklistEntry({
      registryDir,
      title: 'Inbox list ports faithfully',
      itemId: ITEM_ID,
      now: NOW,
    }),
  )
  expect(entry.criteriaRevision).toBe(criteriaRevision)
  expect(entry.status).toBe('open')

  let jobSheetRevision = 0
  await step('queue, preview and assign', () => {
    const queued = enqueueItem({
      registryDir,
      itemId: ITEM_ID,
      now: NOW,
      sourceName: SOURCE_NAME,
      targetName: TARGET_NAME,
    })
    jobSheetRevision = queued.jobSheet.revision
    expect(queued.jobSheet.criteriaRevision).toBe(criteriaRevision)
    expect(queued.jobSheet.sourcePointers).toEqual([FETCH_INBOX, CAP_INBOX_LIST, TITLE_POINT])
    expect(queued.jobSheet.behaviourToPreserve.map((behaviour) => behaviour.criterionId)).toEqual([
      'inbox-fetch-behaviour',
      'inbox-title-data-point',
      'advisor-clean-check',
    ])
    expect(queued.jobSheet.advisorDispositions).toMatchObject([
      { noteId: 'advisor-note-1', disposition: { kind: 'converted' } },
    ])

    const queueFile = join(registryDir, 'queue.json')
    const queueBefore = readFileSync(queueFile, 'utf8')
    const preview = previewHandOff({
      registryDir,
      itemId: ITEM_ID,
      agentId: AGENT,
      targetPath: s.target,
      sourcePath: s.source,
      now: NOW,
    })
    expect(preview.jobSheet.revision).toBe(jobSheetRevision)
    expect(preview.agentId).toBe(AGENT)
    expect(preview.targetPath).toBe(resolve(s.target))
    // A dry-run preview writes nothing.
    expect(readFileSync(queueFile, 'utf8')).toBe(queueBefore)

    const assigned = assignQueuedItem({
      registryDir,
      itemId: ITEM_ID,
      agentId: AGENT,
      targetPath: s.target,
      sourcePath: s.source,
      now: NOW,
    })
    expect(assigned.entry.state).toBe('assigned')
    expect(assigned.handOff.jobSheet).toEqual(preview.jobSheet)

    const row = loadWorkView(registryDir).rows.find((candidate) => candidate.itemId === ITEM_ID)
    expect(row).toMatchObject({ column: 'in-progress', assignee: AGENT })
  })

  await step('stub port lands in throwaway target', () => {
    writeFileSync(
      join(s.target, 'src', 'inbox.ts'),
      [
        'export function fetchInbox(raw: string): string {',
        '  const title = clean(raw).trim();',
        '  return renderInbox(title);',
        '}',
        '',
      ].join('\n'),
    )
    expectTargetOnlyPortLanded(s, targetBefore)
  })

  await step('agent returns proof', () => {
    const proof: ProofRecord = {
      behaviourChecks: [
        {
          kind: 'unit',
          name: 'fetchInbox cleans the raw input',
          result: options.failingCheck ? 'failed' : 'passed',
          evidence: PROOF_EVIDENCE,
        },
      ],
      tiers: [
        {
          tier: 'tier0',
          outcome: 'matched',
          sourcePointer: CAP_INBOX,
          targetPointer: TARGET_CAP_INBOX,
        },
        {
          tier: 'tier1',
          outcome: 'matched',
          sourcePointer: SCREEN_INBOX_LIST,
          targetPointer: TARGET_SCREEN_DESK,
        },
        {
          tier: 'tier2',
          outcome: 'matched',
          sourcePointer: FETCH_INBOX,
          targetPointer: TARGET_FETCH,
        },
        {
          tier: 'tier3',
          outcome: 'matched',
          sourcePointer: TITLE_POINT,
          targetPointer: TARGET_TITLE_POINT,
        },
      ],
      exceptions: [
        {
          tier: 'tier2',
          sourceBehaviour: EXCEPTION_SOURCE_BEHAVIOUR,
          targetDifference: EXCEPTION_DIFFERENCE,
          reason: 'the stub port trims the saved title, recorded for the owner to judge',
          // Smuggled owner approval: the return path must strip it.
          approver: AGENT,
        },
      ],
      leanness: {
        singleUseHelpers: [],
        productionLoc: 4,
        testLoc: 6,
        breachApprover: AGENT,
      },
      // Smuggled owner confirmation: the return path must strip it too.
      ownerConfirmation: { by: AGENT, at: ISO },
    }
    const returned = recordAgentReturn({
      registryDir,
      itemId: ITEM_ID,
      by: AGENT,
      proof,
      expectedCriteriaRevision: criteriaRevision,
      now: NOW,
    })
    // Holder-only return: no owner field survives, whatever was submitted.
    expect(returned.proof?.ownerConfirmation).toBeUndefined()
    expect(returned.proof?.exceptions[0]?.approver).toBeUndefined()
    expect(returned.proof?.leanness?.breachApprover).toBeUndefined()
    // The journey runs the owner gate loop on a product-written proof
    // carrying both evidence gates and the qualification record.
    const stored = findPortItem(registryDir, ITEM_ID)
    if (stored !== null && stored.proof !== undefined && stored.criteria !== undefined) {
      savePortItem(registryDir, {
        ...stored,
        proof: verifiedProofFixture(registryDir, stored, stored.proof),
      })
    }
  })

  return { registryDir, sourceBefore, targetBefore, criteriaRevision, entryId: entry.id }
}

async function statusViaCli(
  s: Seam,
  asProcess: boolean,
): Promise<{
  items: Array<{ id: string; status: string; reason: string; done: boolean; excepted: boolean }>
  itemCounts: { total: number; done: number; excepted: number; notDone: number }
  checklist: { done: number; total: number }
}> {
  const status = asProcess
    ? runAsProcess(s, ['status', '--json'])
    : await runInProcess(s, ['status', '--json'])
  expect(status.code, status.stderr).toBe(0)
  return parseJson(status)
}

/**
 * Ticket #75 (spec #62): one headless journey through the faithful-transfer
 * loop on a renamed throwaway pair, stub agents and stub substrate only.
 * The CLI builds the maps; the proved core seams (criteria gate, queue,
 * board return, checklist MCP) carry the rest of the loop, each step
 * feeding the next.
 */
describe('headless journey through the faithful-transfer loop', { timeout: 120_000 }, () => {
  it('proves the item done only after exception approval and owner confirmation', async () => {
    const s = seam()
    const ctx = await runJourneyToReturn(s, { failingCheck: false, asProcess: true })
    const item = findPortItem(ctx.registryDir, ITEM_ID)
    expect(item).not.toBeNull()
    if (item === null) return

    // Before the owner approvals the item is not done: blocked with the
    // unapproved exception and the missing confirmation named.
    const derived = deriveStatus(item, [])
    expect(derived.status).toBe('inreview')
    expect(derived.reason).toContain(EXCEPTION_DIFFERENCE)
    expect(derived.reason).toContain('owner confirmation is missing')
    const board = deriveBoardState(item, undefined)
    expect(board.column).toBe('blocked')
    expect(board.blockers.join(' ')).toContain(EXCEPTION_DIFFERENCE)

    const beforeApprovals = await statusViaCli(s, true)
    expect(beforeApprovals.items).toMatchObject([{ id: ITEM_ID, status: 'inreview', done: false }])
    expect(beforeApprovals.items[0]?.reason).toContain(EXCEPTION_DIFFERENCE)
    expect(beforeApprovals.itemCounts).toEqual({ total: 1, done: 0, excepted: 0, notDone: 1 })

    // The final gate itself refuses while the exception is unapproved.
    expect(() =>
      confirmItemDone({ registryDir: ctx.registryDir, itemId: ITEM_ID, by: OWNER, now: NOW }),
    ).toThrowError(expect.objectContaining({ code: ATLAS_CODES.boardGateBlocked }))

    // Owner approves the one deliberate difference; still not done, now
    // only awaiting the final confirmation (being checked).
    await step('owner approves exception', () =>
      approveProofException({
        registryDir: ctx.registryDir,
        itemId: ITEM_ID,
        by: OWNER,
        targetDifference: EXCEPTION_DIFFERENCE,
        now: NOW,
      }),
    )
    const awaiting = findPortItem(ctx.registryDir, ITEM_ID)
    if (awaiting === null) throw new Error('item vanished')
    expect(deriveStatus(awaiting, []).status).toBe('inreview')
    expect(deriveBoardState(awaiting, undefined).column).toBe('being-checked')
    expect(loadWorkView(ctx.registryDir).rows[0]).toMatchObject({
      column: 'being-checked',
      unapprovedExceptionCount: 0,
      exceptionCount: 1,
    })

    await step('owner confirms done', () =>
      confirmItemDone({ registryDir: ctx.registryDir, itemId: ITEM_ID, by: OWNER, now: NOW }),
    )
    const doneItem = findPortItem(ctx.registryDir, ITEM_ID)
    if (doneItem === null) throw new Error('item vanished')
    const doneDerived = deriveStatus(doneItem, [])
    expect(doneDerived.status).toBe('verified')
    expect(doneDerived.reason).toContain('with approved exceptions kept visible')
    expect(deriveBoardState(doneItem, undefined).column).toBe('done')
    expect(doneItem.proof?.ownerConfirmation).toMatchObject({ by: OWNER, at: ISO })
    expect(doneItem.proof?.exceptions).toEqual([
      expect.objectContaining({
        targetDifference: EXCEPTION_DIFFERENCE,
        approver: OWNER,
      }),
    ])

    const afterDone = await statusViaCli(s, true)
    expect(afterDone.items).toMatchObject([{ id: ITEM_ID, status: 'verified', done: true }])
    expect(afterDone.items[0]?.excepted).toBe(true)
    expect(afterDone.itemCounts).toEqual({ total: 1, done: 1, excepted: 1, notDone: 0 })

    // The holding stub agent ticks the checklist through the MCP tools, on
    // proof and at the current revisions read back through MCP.
    const server = createAtlasMcpServer({ registryDir: ctx.registryDir })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'port-atlas-journey-test', version: '0.1.0' })
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args })
        const content = result.content as Array<{ type: string; text?: string }>
        const text = content.map((part) => part.text ?? '').join('\n')
        let json: Record<string, unknown> = {}
        try {
          json = JSON.parse(text) as Record<string, unknown>
        } catch {
          // An error result carries coded plain text, not JSON.
        }
        return { isError: result.isError === true, text, json }
      }

      const shown = await call('port_checklist_show', { entryId: ctx.entryId })
      expect(shown.isError).toBe(false)
      expect(shown.json).toMatchObject({
        id: ctx.entryId,
        status: 'open',
        itemId: ITEM_ID,
        currentCriteriaRevision: ctx.criteriaRevision,
      })
      const proofRefs = shown.json.proofRefs as string[]
      expect(proofRefs).toContain(PROOF_EVIDENCE)

      const criteriaShown = await call('port_item_criteria_show', { itemId: ITEM_ID })
      expect(criteriaShown.json.criteriaRevision).toBe(ctx.criteriaRevision)

      // A tick with a proof reference the record does not carry is refused
      // and writes nothing; journey steps stop on coded errors like this.
      const bad = await call('port_checklist_tick', {
        entryId: ctx.entryId,
        by: AGENT,
        proofRef: 'evidence the proof record does not carry',
        expectedRevision: shown.json.rev,
        expectedCriteriaRevision: ctx.criteriaRevision,
      })
      expect(bad.isError, bad.text).toBe(true)
      expect(bad.text).toContain(ATLAS_CODES.checklistProofMismatch)
      expect(findChecklistEntry(ctx.registryDir, ctx.entryId)?.status).toBe('open')
      const refused = await step('mcp tick refusal names the step', (): never => {
        throw new AtlasError({
          code: ATLAS_CODES.checklistProofMismatch,
          message: 'tick refused on proof mismatch',
          why: bad.text,
          fix: 'tick with a proof reference the record carries',
          preserved: 'the checklist entry is unchanged',
        })
      }).catch((error: unknown) => error)
      expect(refused).toMatchObject({
        code: ATLAS_CODES.checklistProofMismatch,
        message: expect.stringContaining('Journey step "mcp tick refusal names the step" failed'),
      })

      const ticked = await step('mcp tick on proof', async () => {
        const result = await call('port_checklist_tick', {
          entryId: ctx.entryId,
          by: AGENT,
          proofRef: PROOF_EVIDENCE,
          expectedRevision: shown.json.rev,
          expectedCriteriaRevision: ctx.criteriaRevision,
        })
        expect(result.isError, result.text).toBe(false)
        return result.json
      })
      expect(ticked).toMatchObject({ id: ctx.entryId, status: 'done', proofRef: PROOF_EVIDENCE })
      expect(findChecklistEntry(ctx.registryDir, ctx.entryId)?.status).toBe('done')
    } finally {
      await client.close()
      await server.close()
    }

    expect(loadChecklistView(ctx.registryDir).progress).toEqual({ done: 1, total: 1 })

    // The throwaway source is byte-identical and clean; the throwaway
    // target holds only the intended port change.
    expectSourceUntouched(s, ctx.sourceBefore)
    expectTargetOnlyPortLanded(s, ctx.targetBefore)
  })

  it('stays not done when the returned behaviour check failed', async () => {
    const s = seam()
    const ctx = await runJourneyToReturn(s, { failingCheck: true, asProcess: false })
    const item = findPortItem(ctx.registryDir, ITEM_ID)
    if (item === null) throw new Error('item vanished')

    const derived = deriveStatus(item, [])
    expect(derived.status).not.toBe('verified')
    expect(derived.reason).toContain('behaviour check "fetchInbox cleans the raw input" failed')
    expect(deriveBoardState(item, undefined).column).toBe('blocked')

    const cliStatus = await statusViaCli(s, false)
    expect(cliStatus.items).toMatchObject([{ id: ITEM_ID, status: 'inreview', done: false }])
    expect(cliStatus.itemCounts.done).toBe(0)

    // Approving the exception does not rescue a failing check: the final
    // gate still refuses, naming the failed check, and writes nothing.
    approveProofException({
      registryDir: ctx.registryDir,
      itemId: ITEM_ID,
      by: OWNER,
      targetDifference: EXCEPTION_DIFFERENCE,
      now: NOW,
    })
    expect(() =>
      confirmItemDone({ registryDir: ctx.registryDir, itemId: ITEM_ID, by: OWNER, now: NOW }),
    ).toThrowError(
      expect.objectContaining({
        code: ATLAS_CODES.boardGateBlocked,
        message: expect.stringContaining('fetchInbox cleans the raw input'),
      }),
    )
    const still = findPortItem(ctx.registryDir, ITEM_ID)
    if (still === null) throw new Error('item vanished')
    expect(still.proof?.ownerConfirmation).toBeUndefined()
    expect(deriveStatus(still, []).status).not.toBe('verified')
    expect(findChecklistEntry(ctx.registryDir, ctx.entryId)?.status).toBe('open')

    // A failed journey step stops with a coded error naming the step:
    // previewing assignment inside the pinned source is refused.
    const previewError = await step('preview inside source', () =>
      previewHandOff({
        registryDir: ctx.registryDir,
        itemId: ITEM_ID,
        agentId: AGENT,
        targetPath: s.source,
        sourcePath: s.source,
      }),
    ).catch((error: unknown) => error)
    expect(previewError).toMatchObject({
      code: ATLAS_CODES.queueTargetInSource,
      message: expect.stringContaining('Journey step "preview inside source" failed'),
    })

    expectSourceUntouched(s, ctx.sourceBefore)
    expectTargetOnlyPortLanded(s, ctx.targetBefore)
  })
})
