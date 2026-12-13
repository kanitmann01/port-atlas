import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EventLog } from '../core/events/log.ts'
import { SliceCache } from './cache.ts'
import {
  buildMiningProposal,
  type MinedEntry,
  minedEntrySignature,
  miningAnswerSchema,
  miningInstruction,
} from './mining.ts'
import { OpenCodeRunner } from './opencode.ts'
import type { PlannedSlice } from './planning.ts'
import { startRun } from './run.ts'
import { createRunnerStub } from './stub.test-utils.ts'

const ENTRY: MinedEntry = {
  tier: 'tier2',
  title: 'Ask panel renders the composer',
  area: 'ask',
  sourceNodeIds: ['agent-desk:Screen/main'],
  evidence: ['src/ask.py:42'],
  confidence: 0.7,
}
const HANG_ENTRY = { ...ENTRY, title: 'Second entry', evidence: ['src/ask.py:9'] }

/** A mining answer as one JSON text event, in OpenCode output shape. */
function textEvent(answer: unknown): string {
  return `console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: JSON.stringify(${JSON.stringify(answer)}) } }))`
}

const VALID_BEHAVIOUR = `${textEvent({ entries: [ENTRY], rationale: 'one window' })}
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`

/** Invalid on the first call (no evidence pointer), valid on the second. */
const RETRY_BEHAVIOUR = `
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length
const bad = { entries: [{ tier: 'tier2', title: 'No evidence', area: 'ask', sourceNodeIds: ['agent-desk:Screen/main'], evidence: [], confidence: 0.5 }] }
const good = { entries: [${JSON.stringify(ENTRY)}] }
const answer = JSON.stringify(calls === 1 ? bad : good)
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
`

function testSlice(key: string, title: string): PlannedSlice {
  return {
    key,
    title,
    nodeIds: ['agent-desk:Screen/main'],
    files: [{ path: 'src/ask.py', text: 'class Ask:\n    pass\n' }],
    report: {
      filesIncluded: 1,
      filesCut: 0,
      charsIncluded: 21,
      charsCut: 0,
      charsWindowCut: 0,
      missingPaths: [],
      pastEndCitations: [],
      truncated: false,
    },
    aliases: [],
  }
}

const SLICE = testSlice('mining:agent-desk:Screen/main', 'Main')

function workspaceDir(): string {
  return mkdtempSync(join(tmpdir(), 'atlas-mining-'))
}

interface RunSetup {
  dir: string
  cacheDir: string
  cache: SliceCache
  eventLog: EventLog
}

function setup(): RunSetup {
  const dir = workspaceDir()
  const cacheDir = join(dir, '.atlas')
  return {
    dir,
    cacheDir,
    cache: new SliceCache(join(cacheDir, 'graph.db')),
    eventLog: new EventLog(join(dir, 'registry', 'events.jsonl')),
  }
}

describe('the mining answer schema', () => {
  it('requires an evidence pointer and a confidence on every entry', () => {
    expect(miningAnswerSchema.safeParse({ entries: [ENTRY] }).success).toBe(true)
    expect(miningAnswerSchema.safeParse({ entries: [{ ...ENTRY, evidence: [] }] }).success).toBe(
      false,
    )
    expect(miningAnswerSchema.safeParse({ entries: [{ ...ENTRY, confidence: 2 }] }).success).toBe(
      false,
    )
    expect(miningAnswerSchema.safeParse({ entries: [] }).success).toBe(false)
  })

  it('names the configured pair, and stays generic without one', () => {
    expect(miningInstruction({ sourceName: 'alpha', targetName: 'beta' })).toContain(
      'port of alpha to beta',
    )
    expect(miningInstruction()).toContain('port of the source repository to the target repository')
    expect(miningInstruction()).toContain('confidence is triage colour only')
  })

  it('states the exact node id format with pair examples and the verbatim rule', () => {
    const named = miningInstruction({ sourceName: 'alpha', targetName: 'beta' })
    expect(named).toContain('<repository>:<Kind>/<local>')
    expect(named).toContain('alpha:File/')
    expect(named).toContain('alpha:Symbol/')
    expect(named).toContain('alpha:Module/')
    expect(named).toContain('nodeIndex')
    expect(named).toContain('verbatim')
    expect(named).toContain('Never invent a node id')
    expect(named).toContain('never use a bare file path as a node id')
    const generic = miningInstruction()
    expect(generic).toContain('<repository>:<Kind>/<local>')
    expect(generic).toContain('<repository>:File/')
  })

  it('refuses an invented file-path sourceNodeId: the builder stays strict', () => {
    const invented = { ...ENTRY, sourceNodeIds: ['src/ask.py'] }
    expect(miningAnswerSchema.safeParse({ entries: [invented] }).success).toBe(false)
    const real = { ...ENTRY, sourceNodeIds: ['agent-desk:File/src/ask.py'] }
    expect(miningAnswerSchema.safeParse({ entries: [real] }).success).toBe(true)
  })

  it('drops entries a rejected proposal already carries, by signature', () => {
    const built = buildMiningProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: SLICE,
      answer: { entries: [ENTRY, HANG_ENTRY] },
      createdAt: '2026-12-13T10:00:00.000Z',
      excludedSignatures: new Set([minedEntrySignature(ENTRY)]),
    })
    expect(built.excluded).toBe(1)
    expect(built.proposal?.kind).toBe('feature')
    const content = built.proposal?.content as { entries: Array<{ title: string }> }
    expect(content.entries.map((entry) => entry.title)).toEqual(['Second entry'])

    const none = buildMiningProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: SLICE,
      answer: { entries: [ENTRY] },
      createdAt: '2026-12-13T10:00:00.000Z',
      excludedSignatures: new Set([minedEntrySignature(ENTRY)]),
    })
    expect(none.proposal).toBeNull()
    expect(none.excluded).toBe(1)
  })
})

describe('a mining run', () => {
  it('sends a mining bundle and writes a feature proposal into proposals/feature', async () => {
    const { cacheDir, cache, eventLog } = setup()
    const stub = createRunnerStub({ behaviour: VALID_BEHAVIOUR })
    const result = await startRun({
      runId: 'run-1',
      task: 'mining',
      slices: [SLICE],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
      pair: { sourceName: 'alpha', targetName: 'beta' },
    }).result

    expect(result.outcome).toBe('succeeded')
    expect(result.slices[0]?.proposalId).toBe('P-001')
    const bundle = JSON.parse(stub.calls()[0]?.stdin ?? '') as {
      task: string
      slice: string
      instruction: string
      outputSchema: { properties?: Record<string, unknown> }
      content: Array<{ path: string }>
    }
    expect(bundle.task).toBe('mining')
    expect(bundle.slice).toBe(SLICE.key)
    expect(bundle.instruction).toContain('port of alpha to beta')
    expect(bundle.outputSchema.properties).toHaveProperty('entries')
    expect(bundle.content).toEqual([{ path: 'src/ask.py', text: 'class Ask:\n    pass\n' }])

    expect(readdirSync(join(cacheDir, 'proposals', 'feature', 'run-1'))).toEqual(['P-001.json'])
    const written = JSON.parse(
      readFileSync(join(cacheDir, 'proposals', 'feature', 'run-1', 'P-001.json'), 'utf8'),
    ) as {
      kind: string
      decision: string
      content: { entries: Array<{ tier: string; evidence: string[]; confidence: number }> }
    }
    expect(written.kind).toBe('feature')
    expect(written.decision).toBe('pending')
    expect(written.content.entries[0]).toMatchObject({
      tier: 'tier2',
      evidence: ['src/ask.py:42'],
      confidence: 0.7,
    })
    cache.close()
  })

  it('retries a slice whose answer fails the schema exactly once', async () => {
    const { cacheDir, cache, eventLog } = setup()
    const stub = createRunnerStub({ behaviour: RETRY_BEHAVIOUR })
    const result = await startRun({
      runId: 'run-1',
      task: 'mining',
      slices: [SLICE],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
    }).result

    expect(result.outcome).toBe('succeeded')
    expect(result.slices[0]?.attempts).toBe(2)
    expect(stub.calls()).toHaveLength(2)
    cache.close()
  })

  it('skips a cached slice with no CLI call', async () => {
    const { cacheDir, cache, eventLog } = setup()
    const stub = createRunnerStub({ behaviour: VALID_BEHAVIOUR })
    const start = (): ReturnType<typeof startRun> =>
      startRun({
        runId: 'run-1',
        task: 'mining',
        slices: [SLICE],
        createRunner: () => new OpenCodeRunner({ env: stub.env }),
        runnerName: 'opencode',
        concurrency: 1,
        runFolder: join(cacheDir, 'runs', 'run-1'),
        cacheDir,
        cache,
        eventLog,
      })
    expect((await start().result).slices[0]?.state).toBe('succeeded')
    const calls = stub.calls().length
    const second = await start().result
    expect(second.slices[0]?.state).toBe('cached')
    expect(second.tokensUsed).toBe(0)
    expect(stub.calls()).toHaveLength(calls)
    cache.close()
  })

  it('cancel starts no new slice and signals the running CLI', async () => {
    const { cacheDir, cache, eventLog } = setup()
    const stub = createRunnerStub({
      behaviour: `
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length
if (calls === 1) {
  ${textEvent({ entries: [ENTRY] })}
} else {
  fs.writeFileSync(logPath + '.marker', 'running')
  setTimeout(() => {}, 60000)
}
`,
    })
    const slices = [
      testSlice('mining:agent-desk:Screen/one', 'One'),
      testSlice('mining:agent-desk:Screen/two', 'Two'),
      testSlice('mining:agent-desk:Screen/three', 'Three'),
    ]
    const handle = startRun({
      runId: 'run-1',
      task: 'mining',
      slices,
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
    })
    const marker = join(stub.dir, 'calls.jsonl.marker')
    for (let i = 0; i < 500 && !existsSync(marker); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(existsSync(marker)).toBe(true)
    handle.cancel()
    const result = await handle.result
    expect(result.outcome).toBe('cancelled')
    expect(result.slices[0]?.state).toBe('succeeded')
    expect(result.slices[1]?.state).toBe('failed')
    expect(result.slices[1]?.reason).toBe('cancelled')
    expect(result.slices[2]?.state).toBe('queued')
    expect(stub.calls()).toHaveLength(2)
    cache.close()
  })

  it('writes no proposal when every entry was already rejected', async () => {
    const { cacheDir, cache, eventLog } = setup()
    const stub = createRunnerStub({ behaviour: VALID_BEHAVIOUR })
    const result = await startRun({
      runId: 'run-1',
      task: 'mining',
      slices: [SLICE],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
      excludedMinedEntries: new Set([minedEntrySignature(ENTRY)]),
    }).result
    expect(result.outcome).toBe('succeeded')
    expect(result.slices[0]?.proposalId).toBeUndefined()
    expect(existsSync(join(cacheDir, 'proposals', 'feature', 'run-1', 'P-001.json'))).toBe(false)
    cache.close()
  })
})
