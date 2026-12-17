import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EventLog } from '../core/events/log.ts'
import { GraphStore } from '../core/graph/store.ts'
import { buildJobSheet } from '../core/queue/job-sheet.ts'
import type { Node, PortItem } from '../shared/contracts.ts'
import { SliceCache } from './cache.ts'
import {
  buildCriteriaDraftProposal,
  criteriaDraftAnswerSchema,
  criteriaDraftInstruction,
  criteriaDraftTaskDefinition,
} from './criteria-draft.ts'
import { OpenCodeRunner } from './opencode.ts'
import type { PlannedSlice } from './planning.ts'
import { MAX_SLICE_CHARS, planCriteriaDraftSlices, sliceChars } from './planning.ts'
import { startRun } from './run.ts'
import { createRunnerStub } from './stub.test-utils.ts'

const ISO = '2026-12-13T10:00:00.000Z'

function node(id: string, kind: string, file?: string, line?: number): Node {
  return {
    id,
    repo: 'agent-desk',
    kind,
    label: id.split('/').at(-1) ?? id,
    ...(file === undefined ? {} : { file }),
    ...(line === undefined ? {} : { line }),
    props: {},
    provenance: 'parsed',
    extractor: 'test',
  }
}

function storeWith(nodes: Node[]): GraphStore {
  const store = new GraphStore(':memory:')
  const build = store.createBuild({
    builtAt: ISO,
    substrate: 'graphify',
    repos: {
      'agent-desk': {
        commit: 'a'.repeat(40),
        exportedAt: ISO,
        outcome: 'built',
      },
    },
  })
  store.writeGraph(build.id, nodes, [])
  store.setCurrentBuild(build.id)
  return store
}

function exportWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-criteria-export-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

function item(fields: Partial<PortItem> = {}): PortItem {
  return {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Hello capability',
    area: 'greeting',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/src/app.py'],
    links: [],
    tickets: [],
    ...fields,
  }
}

function testSlice(overrides: Partial<PlannedSlice> = {}): PlannedSlice {
  const jobSheet = buildJobSheet(item(), { revision: 1, generatedAt: ISO })
  return {
    key: 'criteria-draft:agent-desk:Item/F-001',
    title: 'Hello capability',
    nodeIds: ['agent-desk:File/src/app.py'],
    files: [{ path: 'src/app.py', text: 'def hello(name):\n    return "hi " + name\n' }],
    nodeIndex: { ids: ['agent-desk:File/src/app.py'], omitted: 0 },
    tierAvailability: { source: ['tier2'], target: ['tier2'] },
    criteriaDraft: {
      itemId: 'F-001',
      title: 'Hello capability',
      modules: ['src'],
      jobSheet,
      tierPointers: [
        {
          tier: 'tier2',
          pointer: 'agent-desk:src/app.py:1',
          sourceNodeId: 'agent-desk:File/src/app.py',
        },
      ],
    },
    report: {
      filesIncluded: 1,
      filesCut: 0,
      charsIncluded: 43,
      charsCut: 0,
      charsWindowCut: 0,
      missingPaths: [],
      pastEndCitations: [],
      truncated: false,
    },
    aliases: [],
    ...overrides,
  }
}

const VALID_ENTRY = {
  tier: 'tier2' as const,
  currentBehaviour: 'hello(name) returns hi plus the name',
  expectedBehaviour: 'hello(name) returns hi plus the name',
  evidence: ['src/app.py:1', 'agent-desk:File/src/app.py'],
}

const VALID_ANSWER = {
  entries: [VALID_ENTRY],
  rationale: 'Read from the source slice.',
}

function textEvent(answer: unknown, tokens = { input: 10, output: 5 }): string {
  return `console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: ${JSON.stringify(JSON.stringify(answer))} } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: ${JSON.stringify(tokens)} } }))`
}

function workspaceDir(): string {
  return mkdtempSync(join(tmpdir(), 'atlas-criteria-'))
}

describe('the criteria-draft answer schema and instruction', () => {
  it('requires criteria fields and grounded evidence, and refuses duplicate ids', () => {
    expect(criteriaDraftAnswerSchema.safeParse(VALID_ANSWER).success).toBe(true)
    expect(criteriaDraftAnswerSchema.safeParse({ entries: [] }).success).toBe(false)
    expect(
      criteriaDraftAnswerSchema.safeParse({
        entries: [{ ...VALID_ENTRY, evidence: [] }],
      }).success,
    ).toBe(false)
    expect(
      criteriaDraftAnswerSchema.safeParse({
        entries: [
          { ...VALID_ENTRY, id: 'c1' },
          { ...VALID_ENTRY, id: 'c1' },
        ],
      }).success,
    ).toBe(false)
  })

  it('names the item, the pair and the grounding and no-porting rules', () => {
    const instruction = criteriaDraftInstruction(
      { itemId: 'F-001', modules: ['src'] },
      { sourceName: 'alpha', targetName: 'beta' },
    )
    expect(instruction).toContain('F-001')
    expect(instruction).toContain('port of alpha to beta')
    expect(instruction).toContain('Edit nothing')
    expect(instruction).toContain('nodeIndex')
    expect(instruction).toContain('Never invent a node id')
    expect(instruction).toContain('never cite a file or node that is not in this bundle')
    expect(instruction).toContain('owner')
    expect(criteriaDraftInstruction()).toContain('the source repository')
    const definition = criteriaDraftTaskDefinition({ itemId: 'F-001' })
    expect(definition.vocabulary).toEqual({ kinds: [], relations: [] })
    expect(definition.outputSchema).toBeTruthy()
  })
})

describe('planning criteria-draft slices', () => {
  it('plans one slice per item with its job sheet, tier pointers, node index and excerpts', () => {
    const store = storeWith([
      node('agent-desk:File/src/app.py', 'File', 'src/app.py'),
      node('agent-desk:Symbol/hello', 'Symbol', 'src/app.py', 1),
    ])
    const exportDir = exportWith({ 'src/app.py': 'def hello(name):\n    return "hi " + name\n' })
    const storedSheet = buildJobSheet(item(), { revision: 3, generatedAt: ISO })
    const slices = planCriteriaDraftSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportDir,
      items: [
        item({
          tierPointers: [
            {
              tier: 'tier2',
              pointer: 'agent-desk:src/app.py:1',
              sourceNodeId: 'agent-desk:File/src/app.py',
            },
          ],
        }),
      ],
      jobSheets: new Map([['F-001', storedSheet]]),
    })
    expect(slices).toHaveLength(1)
    const slice = slices[0]
    expect(slice?.key).toBe('criteria-draft:agent-desk:Item/F-001')
    expect(slice?.files.map((file) => file.path)).toEqual(['src/app.py'])
    expect(slice?.nodeIndex?.ids).toEqual(['agent-desk:File/src/app.py', 'agent-desk:Symbol/hello'])
    expect(slice?.tierAvailability?.source).toEqual(['tier2'])
    expect(slice?.criteriaDraft?.itemId).toBe('F-001')
    expect(slice?.criteriaDraft?.sourceRepository).toBe('agent-desk')
    expect(slice?.criteriaDraft?.modules).toEqual(['src'])
    expect(slice?.criteriaDraft?.jobSheet).toEqual(storedSheet)
    expect(slice?.criteriaDraft?.tierPointers).toHaveLength(1)
    expect(slice?.report.missingPaths).toEqual([])
    // Preflight token estimate includes the item scope text.
    expect(sliceChars(slice as PlannedSlice)).toBeGreaterThan(
      (slice?.files.reduce((sum, file) => sum + file.text.length, 0) ?? 0) +
        (slice?.nodeIndex?.ids.join('\n').length ?? 0),
    )
    store.close()
  })

  it('keeps a stable preview job sheet for an unqueued item and reports missing paths', () => {
    const store = storeWith([node('agent-desk:File/src/missing.py', 'File', 'src/missing.py')])
    const exportDir = exportWith({})
    const first = planCriteriaDraftSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportDir,
      items: [item({ sourceNodeIds: ['agent-desk:File/src/missing.py'] })],
    })[0]
    const second = planCriteriaDraftSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportDir,
      items: [item({ sourceNodeIds: ['agent-desk:File/src/missing.py'] })],
    })[0]
    expect(first?.criteriaDraft?.jobSheet).toEqual(second?.criteriaDraft?.jobSheet)
    expect(first?.files).toEqual([])
    expect(first?.report.missingPaths).toContain('src/missing.py')
    store.close()
  })

  it('respects the slice character bound on large source files', () => {
    const store = storeWith([node('agent-desk:File/src/big.py', 'File', 'src/big.py')])
    const exportDir = exportWith({ 'src/big.py': 'x'.repeat(35_000) })
    const slice = planCriteriaDraftSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportDir,
      items: [item({ sourceNodeIds: ['agent-desk:File/src/big.py'] })],
    })[0]
    expect(slice?.report.truncated).toBe(true)
    expect(slice?.report.charsIncluded).toBe(MAX_SLICE_CHARS)
    expect(slice?.files.reduce((sum, file) => sum + file.text.length, 0)).toBe(MAX_SLICE_CHARS)
    store.close()
  })
})

describe('building a criteria-draft proposal', () => {
  it('assigns ids, validates criteria contracts and grounds evidence', () => {
    const built = buildCriteriaDraftProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: testSlice(),
      answer: VALID_ANSWER,
      createdAt: ISO,
    })
    expect(built.answerRefusal).toBeUndefined()
    expect(built.proposal?.kind).toBe('criteria')
    expect(built.proposal?.item).toBe('F-001')
    expect(built.proposal?.entries[0]).toMatchObject({
      id: 'criterion-1',
      tier: 'tier2',
      currentBehaviour: VALID_ENTRY.currentBehaviour,
      expectedBehaviour: VALID_ENTRY.expectedBehaviour,
      evidence: VALID_ENTRY.evidence,
    })
    expect(built.proposal?.decision).toBe('pending')
    expect(built.proposal?.sourceEvidence).toContain('src/app.py:1')
  })

  it('keeps explicit ids and numbers missing ids around them', () => {
    const built = buildCriteriaDraftProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: testSlice(),
      answer: {
        entries: [{ ...VALID_ENTRY, id: 'criterion-2' }, { ...VALID_ENTRY }],
      },
      createdAt: ISO,
    })
    expect(built.proposal?.entries.map((entry) => entry.id)).toEqual(['criterion-2', 'criterion-1'])
  })

  it('refuses criteria claiming tiers absent from the source extraction', () => {
    const built = buildCriteriaDraftProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: testSlice(),
      answer: {
        entries: [{ ...VALID_ENTRY, tier: 'tier0' }],
      },
      createdAt: ISO,
    })
    expect(built.proposal).toBeNull()
    expect(built.answerRefusal?.issues.join(' ')).toContain('not present in the source extraction')
  })

  it('refuses wrong repo tokens, arbitrary prefixes and unprovided ids from a truncated index', () => {
    for (const pointer of [
      'nexuus-bot:src/app.py:1',
      'nexuus-bot:File/src/app.py',
      'File/src/app.py:1',
      'src/app.py extra',
    ]) {
      const built = buildCriteriaDraftProposal({
        id: 'P-001',
        runId: 'run-1',
        slice: testSlice(),
        answer: { entries: [{ ...VALID_ENTRY, evidence: [pointer] }] },
        createdAt: ISO,
      })
      expect(built.proposal, pointer).toBeNull()
      expect(built.answerRefusal?.issues.join(' '), pointer).toContain('not grounded')
    }
    const truncated = buildCriteriaDraftProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: testSlice({
        nodeIndex: { ids: ['agent-desk:File/src/app.py'], omitted: 3 },
      }),
      answer: {
        entries: [{ ...VALID_ENTRY, evidence: ['agent-desk:Symbol/hidden'] }],
      },
      createdAt: ISO,
    })
    expect(truncated.proposal).toBeNull()
    expect(truncated.answerRefusal?.issues.join(' ')).toContain('agent-desk:Symbol/hidden')
  })

  it('refuses fabricated node or file evidence instead of writing it', () => {
    const nodeFake = buildCriteriaDraftProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: testSlice(),
      answer: {
        entries: [{ ...VALID_ENTRY, evidence: ['agent-desk:File/src/other.py'] }],
      },
      createdAt: ISO,
    })
    expect(nodeFake.proposal).toBeNull()
    expect(nodeFake.answerRefusal?.issues.join(' ')).toContain('not grounded')
    expect(nodeFake.answerRefusal?.issues.join(' ')).toContain('agent-desk:File/src/other.py')

    const fileFake = buildCriteriaDraftProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: testSlice(),
      answer: {
        entries: [{ ...VALID_ENTRY, evidence: ['src/other.py:1'] }],
      },
      createdAt: ISO,
    })
    expect(fileFake.proposal).toBeNull()
    expect(fileFake.answerRefusal?.issues.join(' ')).toContain('src/other.py:1')
  })
})

describe('a criteria-draft run at the runner seam', () => {
  it('sends a scoped, read-only bundle and writes a criteria proposal with token usage logged', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({ behaviour: textEvent(VALID_ANSWER) })
    const slice = testSlice()
    const runFolder = join(cacheDir, 'runs', 'run-1')

    const result = await startRun({
      runId: 'run-1',
      task: 'criteria-draft',
      slices: [slice],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder,
      cacheDir,
      cache,
      eventLog,
      pair: { sourceName: 'alpha', targetName: 'beta' },
    }).result

    expect(result.outcome).toBe('succeeded')
    expect(result.tokensUsed).toBe(15)
    expect(result.slices[0]?.proposalId).toBe('P-001')
    expect(readdirSync(join(cacheDir, 'proposals', 'criteria', 'run-1'))).toEqual(['P-001.json'])
    const proposal = JSON.parse(
      readFileSync(join(cacheDir, 'proposals', 'criteria', 'run-1', 'P-001.json'), 'utf8'),
    ) as {
      kind: string
      item: string
      decision: string
      entries: Array<{ id: string; evidence: string[] }>
    }
    expect(proposal.kind).toBe('criteria')
    expect(proposal.item).toBe('F-001')
    expect(proposal.decision).toBe('pending')
    expect(proposal.entries[0]?.id).toBe('criterion-1')
    expect(proposal.entries[0]?.evidence).toEqual(['src/app.py:1', 'agent-desk:File/src/app.py'])

    const call = stub.calls()[0]
    expect(call?.cwd.replace(/\\/g, '/')).toContain('/.atlas/runs/run-1')
    const config = JSON.parse(call?.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
      permissions: Array<{ action: string; effect: string }>
    }
    expect(config.permissions).toEqual(
      expect.arrayContaining([
        { action: 'edit', resource: '*', effect: 'deny' },
        { action: 'shell', resource: '*', effect: 'deny' },
      ]),
    )
    const bundle = JSON.parse(call?.stdin ?? '') as {
      task: string
      item: string
      module: string
      modules: string[]
      instruction: string
      content: Array<{ path: string; text: string }>
      nodeIndex: { ids: string[] }
      jobSheet: { itemId: string }
      tierPointers: Array<{ pointer: string }>
      tierAvailability: { source: string[]; target: string[] }
      outputSchema: { properties?: Record<string, unknown> }
    }
    expect(bundle.task).toBe('criteria-draft')
    expect(bundle.item).toBe('F-001')
    expect(bundle.module).toBe('src')
    expect(bundle.modules).toEqual(['src'])
    expect(bundle.jobSheet.itemId).toBe('F-001')
    expect(bundle.tierPointers[0]?.pointer).toBe('agent-desk:src/app.py:1')
    expect(bundle.nodeIndex.ids).toContain('agent-desk:File/src/app.py')
    expect(bundle.tierAvailability.source).toEqual(['tier2'])
    expect(bundle.content.map((file) => file.path)).toEqual(['src/app.py'])
    expect(bundle.instruction).toContain('F-001')
    expect(bundle.instruction).toContain('port of alpha to beta')
    expect(bundle.outputSchema.properties).toHaveProperty('entries')
    expect(call?.stdin).not.toContain(dir)

    expect(eventLog.read().map((event) => event.kind)).toEqual([
      'run.started',
      'swarm.call',
      'run.finished',
    ])
    const callEvent = eventLog.read()[1]
    expect(callEvent?.subjectId).toBe('criteria-draft:agent-desk:Item/F-001')
    expect(callEvent?.tokens?.total).toBe(15)
    cache.close()
  })

  it('retries a schema failure exactly once and records both calls', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({
      behaviour: `
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length
const answer = calls === 1
  ? JSON.stringify({ entries: [] })
  : JSON.stringify(${JSON.stringify(VALID_ANSWER)})
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`,
    })
    const result = await startRun({
      runId: 'run-2',
      task: 'criteria-draft',
      slices: [testSlice()],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-2'),
      cacheDir,
      cache,
      eventLog,
    }).result
    expect(result.outcome).toBe('succeeded')
    expect(result.slices[0]?.attempts).toBe(2)
    expect(stub.calls()).toHaveLength(2)
    expect(eventLog.read().map((event) => event.kind)).toEqual([
      'run.started',
      'swarm.call',
      'swarm.call',
      'run.finished',
    ])
    cache.close()
  })

  it('skips a slice whose input digest already succeeded with no CLI call', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({ behaviour: textEvent(VALID_ANSWER) })
    const run = (runId: string) =>
      startRun({
        runId,
        task: 'criteria-draft',
        slices: [testSlice()],
        createRunner: () => new OpenCodeRunner({ env: stub.env }),
        runnerName: 'opencode',
        concurrency: 1,
        runFolder: join(cacheDir, 'runs', runId),
        cacheDir,
        cache,
        eventLog,
      }).result

    const first = await run('run-first')
    expect(first.slices[0]?.state).toBe('succeeded')
    expect(first.tokensUsed).toBe(15)
    const second = await run('run-second')
    expect(second.slices[0]?.state).toBe('cached')
    expect(second.slices[0]?.attempts).toBe(0)
    expect(second.tokensUsed).toBe(0)
    expect(second.slices[0]?.proposalId).toBe('P-001')
    expect(second.slices[0]?.originRunId).toBe('run-first')
    expect(stub.calls()).toHaveLength(1)
    cache.close()
  })

  it('fails twice and writes no proposal when evidence is fabricated', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const fakeAnswer = {
      entries: [{ ...VALID_ENTRY, evidence: ['agent-desk:File/src/fake.py'] }],
    }
    const stub = createRunnerStub({ behaviour: textEvent(fakeAnswer) })
    const result = await startRun({
      runId: 'run-fake',
      task: 'criteria-draft',
      slices: [testSlice()],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-fake'),
      cacheDir,
      cache,
      eventLog,
    }).result
    expect(result.outcome).toBe('partial')
    expect(result.slices[0]?.state).toBe('failed')
    expect(result.slices[0]?.attempts).toBe(2)
    expect(result.slices[0]?.reason).toBe(
      'ATLAS_RUNNER_OUTPUT_INVALID: criteria-draft answer refused: 1 issue',
    )
    expect(result.slices[0]?.reason).not.toContain('agent-desk:File/src/fake.py')
    expect(existsSync(join(cacheDir, 'proposals', 'criteria'))).toBe(false)
    expect(stub.calls()).toHaveLength(2)
    cache.close()
  })
})
