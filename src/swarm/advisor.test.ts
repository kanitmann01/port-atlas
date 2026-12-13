import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EventLog } from '../core/events/log.ts'
import { advisorAnswerSchema, advisorInstruction, planAdvisorSlice } from './advisor.ts'
import { SliceCache } from './cache.ts'
import { OpenCodeRunner } from './opencode.ts'
import { startRun } from './run.ts'
import { createRunnerStub } from './stub.test-utils.ts'

function workspaceDir(): string {
  return mkdtempSync(join(tmpdir(), 'atlas-advisor-'))
}

const VALID_BEHAVIOUR = `
const answer = JSON.stringify({
  notes: [
    { id: 'note-1', text: 'Watch pan: zoom touches its shared state', evidence: ['pan.py'] },
    { text: 'Tangling in zoom handler needs a recorded choice' }
  ]
})
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
`

describe('the advisor answer schema', () => {
  it('requires note text and refuses duplicate note ids', () => {
    expect(advisorAnswerSchema.safeParse({ notes: [{ text: 'watch this' }] }).success).toBe(true)
    expect(advisorAnswerSchema.safeParse({ notes: [{}] }).success).toBe(false)
    expect(
      advisorAnswerSchema.safeParse({
        notes: [
          { id: 'n1', text: 'one' },
          { id: 'n1', text: 'two' },
        ],
      }).success,
    ).toBe(false)
  })

  it('names only the job module and editing nothing in the instruction', () => {
    const instruction = advisorInstruction({ itemId: 'F-012', module: 'zoom' })
    expect(instruction).toContain('zoom')
    expect(instruction).toContain('F-012')
    expect(instruction.toLowerCase()).toContain('only')
    expect(instruction.toLowerCase()).toContain('edit nothing')
    expect(instruction.toLowerCase()).toContain('risk notes')
  })
})

describe('planAdvisorSlice', () => {
  it('builds one slice scoped to the named module only', () => {
    const slice = planAdvisorSlice({
      sourceRepository: 'agent-desk',
      module: 'zoom',
      nodeIds: ['agent-desk:File/zoom.py'],
      files: [{ path: 'zoom.py', text: 'class Zoom:\n    pass\n' }],
    })
    expect(slice.key).toBe('advisor:agent-desk:Module/zoom')
    expect(slice.files).toEqual([{ path: 'zoom.py', text: 'class Zoom:\n    pass\n' }])
    expect(slice.nodeIds).toEqual(['agent-desk:File/zoom.py'])
    expect(slice.report.filesIncluded).toBe(1)
  })

  it('refuses an empty module or an empty file list', () => {
    expect(() =>
      planAdvisorSlice({ sourceRepository: 'agent-desk', module: '', nodeIds: [], files: [] }),
    ).toThrow(/module/)
    expect(() =>
      planAdvisorSlice({
        sourceRepository: 'agent-desk',
        module: 'zoom',
        nodeIds: [],
        files: [],
      }),
    ).toThrow(/files/)
  })
})

describe('an advisor run at the runner seam', () => {
  it('sends only the named module, edits nothing, and emits notes as a proposal', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({ behaviour: VALID_BEHAVIOUR })
    const slice = planAdvisorSlice({
      sourceRepository: 'agent-desk',
      module: 'zoom',
      nodeIds: ['agent-desk:File/zoom.py'],
      files: [{ path: 'zoom.py', text: 'class Zoom:\n    pass\n' }],
    })

    const result = await startRun({
      runId: 'run-advisor-1',
      task: 'advisor',
      slices: [slice],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-advisor-1'),
      cacheDir,
      cache,
      eventLog,
      advisor: { itemId: 'F-012', module: 'zoom' },
    }).result

    expect(result.outcome).toBe('succeeded')
    expect(result.slices[0]?.proposalId).toBe('P-001')
    expect(stub.calls()).toHaveLength(1)

    const bundle = JSON.parse(stub.calls()[0]?.stdin ?? '') as {
      task: string
      item: string
      module: string
      instruction: string
      content: Array<{ path: string; text: string }>
      outputSchema: { properties?: Record<string, unknown> }
    }
    expect(bundle.task).toBe('advisor')
    expect(bundle.item).toBe('F-012')
    expect(bundle.module).toBe('zoom')
    expect(bundle.instruction.toLowerCase()).toContain('edit nothing')
    expect(bundle.content).toEqual([{ path: 'zoom.py', text: 'class Zoom:\n    pass\n' }])
    expect(bundle.outputSchema.properties).toHaveProperty('notes')

    expect(readdirSync(join(cacheDir, 'proposals', 'advisor', 'run-advisor-1'))).toEqual([
      'P-001.json',
    ])
    const proposal = JSON.parse(
      readFileSync(join(cacheDir, 'proposals', 'advisor', 'run-advisor-1', 'P-001.json'), 'utf8'),
    ) as {
      kind: string
      item: string
      module: string
      decision: string
      notes: Array<{ id: string; text: string }>
      sourceEvidence: string[]
    }
    expect(proposal.kind).toBe('advisor')
    expect(proposal.item).toBe('F-012')
    expect(proposal.module).toBe('zoom')
    expect(proposal.decision).toBe('pending')
    expect(proposal.notes[0]?.id).toBe('note-1')
    expect(proposal.notes[1]?.id).toBe('advisor-2')
    expect(proposal.notes[1]?.text).toContain('Tangling')
    expect(proposal.sourceEvidence).toContain('zoom.py')
    cache.close()
  })

  it('retries a schema failure exactly once at the runner seam', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({
      behaviour: `
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length
const answer = calls === 1
  ? JSON.stringify({ notes: 'broken' })
  : JSON.stringify({ notes: [] })
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
`,
    })
    const slice = planAdvisorSlice({
      sourceRepository: 'agent-desk',
      module: 'zoom',
      nodeIds: ['agent-desk:File/zoom.py'],
      files: [{ path: 'zoom.py', text: 'class Zoom:\n    pass\n' }],
    })
    const result = await startRun({
      runId: 'run-advisor-2',
      task: 'advisor',
      slices: [slice],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-advisor-2'),
      cacheDir,
      cache,
      eventLog,
      advisor: { itemId: 'F-012', module: 'zoom' },
    }).result
    expect(result.outcome).toBe('succeeded')
    expect(stub.calls()).toHaveLength(2)
    cache.close()
  })
})

describe('post-port advisor mode', () => {
  it('instructs comparison of new target code against approved criteria only', () => {
    const instruction = advisorInstruction({
      itemId: 'F-012',
      module: 'zoom',
      mode: 'post-port',
      criteria: ['Zoom centres on the pointer'],
    })
    expect(instruction).toContain('Zoom centres on the pointer')
    expect(instruction.toLowerCase()).toContain('target')
    expect(instruction.toLowerCase()).toContain('criteria only')
    expect(instruction.toLowerCase()).toContain('gap')
    expect(instruction.toLowerCase()).toContain('edit nothing')
  })

  it('plans a post-port slice scoped to target files and requires criteria', () => {
    const slice = planAdvisorSlice({
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      module: 'zoom',
      mode: 'post-port',
      criteria: ['Zoom centres on the pointer'],
      nodeIds: ['nexuus-bot:File/src/zoom.ts'],
      files: [{ path: 'src/zoom.ts', text: 'export const zoom = 1' }],
    })
    expect(slice.key).toContain('nexuus-bot')
    expect(slice.files).toEqual([{ path: 'src/zoom.ts', text: 'export const zoom = 1' }])
    expect(() =>
      planAdvisorSlice({
        sourceRepository: 'agent-desk',
        targetRepository: 'nexuus-bot',
        module: 'zoom',
        mode: 'post-port',
        criteria: [],
        nodeIds: [],
        files: [{ path: 'src/zoom.ts', text: 'x' }],
      }),
    ).toThrow(/criteria/)
  })

  it('bundles criteria and target files only, and validates gap notes as a proposal', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({ behaviour: VALID_BEHAVIOUR })
    const slice = planAdvisorSlice({
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      module: 'zoom',
      mode: 'post-port',
      criteria: ['Zoom centres on the pointer'],
      nodeIds: ['nexuus-bot:File/src/zoom.ts'],
      files: [{ path: 'src/zoom.ts', text: 'export const zoom = 1' }],
    })
    const result = await startRun({
      runId: 'run-advisor-post-1',
      task: 'advisor',
      slices: [slice],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-advisor-post-1'),
      cacheDir,
      cache,
      eventLog,
      advisor: {
        itemId: 'F-012',
        module: 'zoom',
        mode: 'post-port',
        criteria: ['Zoom centres on the pointer'],
      },
    }).result
    expect(result.outcome).toBe('succeeded')
    const raw = stub.calls()[0]?.stdin ?? ''
    const bundle = JSON.parse(raw) as {
      mode?: string
      criteria?: string[]
      content: Array<{ path: string; text: string }>
      instruction: string
    }
    expect(bundle.mode).toBe('post-port')
    expect(bundle.criteria).toEqual(['Zoom centres on the pointer'])
    expect(bundle.content).toEqual([{ path: 'src/zoom.ts', text: 'export const zoom = 1' }])
    expect(raw).not.toContain('zoom.py')
    expect(raw).not.toContain('agent-desk:File')
    const proposal = JSON.parse(
      readFileSync(
        join(cacheDir, 'proposals', 'advisor', 'run-advisor-post-1', 'P-001.json'),
        'utf8',
      ),
    ) as { kind: string; mode?: string; notes: Array<{ id: string }> }
    expect(proposal.kind).toBe('advisor')
    expect(proposal.mode).toBe('post-port')
    expect(proposal.notes[0]?.id).toBe('note-1')
    cache.close()
  })
})
