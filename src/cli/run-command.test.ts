import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { criteriaGate } from '../core/criteria/gate.ts'
import { EventLog } from '../core/events/log.ts'
import { resolveExecutable } from '../core/exec/exec.ts'
import { JobStore } from '../core/jobs/store.ts'
import { findPortItem, savePortItem } from '../core/registry/items.ts'
import { decideProposal } from '../core/review/decide.ts'
import { DB_FILE } from '../core/workspace/config.ts'
import { RUNNER_ORDER } from '../swarm/detect.ts'
import { createRunnerStub, type RunnerStub } from '../swarm/stub.test-utils.ts'
import { createSeam, git, runAsProcess, runInProcess, type Seam } from './seam.test-utils.ts'

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

/** A valid ontology answer, said the way OpenCode's JSON output says it. */
const VALID_ANSWER_BEHAVIOUR = `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: JSON.stringify({ types: [{ name: 'Screen', definition: 'A product surface' }], relations: [{ name: 'renders', definition: 'A screen draws a panel' }], rationale: 'The GUI has screens.' }) } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', reason: 'stop', tokens: { input: 100, output: 20 } } }))
`

/** A complete four-tier mapping answer for the seam's linked File item. */
function completeMappingAnswer(itemId: string) {
  const matched = (tier: 'tier0' | 'tier1' | 'tier2' | 'tier3') => ({
    tier,
    outcome: 'matched',
    sourcePointer: 'agent-desk:File/src/app.py',
    targetPointer: 'nexuus-bot:File/src/app.ts',
    evidence: ['src/app.py:1'],
  })
  return {
    itemId,
    conformance: [matched('tier0'), matched('tier1'), matched('tier2'), matched('tier3')],
  }
}

/** A runner stub on the seam PATH, so the CLI finds it first. */
function withRunner(seam: Seam, stub: RunnerStub): NodeJS.ProcessEnv {
  return { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }
}

/** init and build the graph in the seam workspace. */
function prepare(s: Seam, env: NodeJS.ProcessEnv = s.env, runner = 'opencode'): void {
  expect(
    runAsProcess(
      s,
      ['init', '--source', s.source, '--target', s.target, '--owner', 'acme', '--runner', runner],
      env,
    ).code,
  ).toBe(0)
  const build = runAsProcess(s, ['build'], env)
  expect(build.code, build.stderr).toBe(0)
}

/** Seed the item an advisor run scopes to: one source file, criteria at revision 1 unless omitted. */
function seedAdvisorItem(s: Seam, withCriteria = true): void {
  savePortItem(join(s.workspace, 'registry'), {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Hello capability',
    area: 'greeting',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/src/app.py'],
    links: [],
    tickets: [],
    ...(withCriteria
      ? {
          criteria: {
            revision: 1,
            entries: [
              {
                id: 'hello-check',
                tier: 'tier2' as const,
                currentBehaviour: 'hello(name) returns hi plus the name',
                expectedBehaviour: 'hello(name) returns hi plus the name',
                evidence: ['src/app.py:1'],
              },
            ],
            advisorNotes: [],
          },
        }
      : {}),
  })
}

/** Seed the item a criteria-draft run scopes to: one source file and tier pointers. */
function seedCriteriaItem(
  s: Seam,
  id = 'F-001',
  overrides: Partial<Parameters<typeof savePortItem>[1]> = {},
): void {
  savePortItem(join(s.workspace, 'registry'), {
    schemaVersion: 1,
    id,
    title: `Hello capability ${id}`,
    area: 'greeting',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/src/app.py'],
    tierPointers: [
      {
        tier: 'tier2',
        pointer: 'agent-desk:src/app.py:1',
        sourceNodeId: 'agent-desk:File/src/app.py',
      },
    ],
    evidence: ['agent-desk:src/app.py:1'],
    links: [],
    tickets: [],
    ...overrides,
  })
}

/** A criteria-draft answer for the seam source file. */
function criteriaAnswer(evidence = 'src/app.py:1') {
  return {
    entries: [
      {
        tier: 'tier2',
        currentBehaviour: 'hello(name) returns hi plus the name',
        expectedBehaviour: 'hello(name) returns hi plus the name',
        evidence: [evidence],
      },
    ],
    rationale: 'Read from the pinned source slice.',
  }
}

/** A stub behaviour that prints one criteria-draft answer with token usage. */
function criteriaBehaviour(answer: unknown): string {
  return `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: ${JSON.stringify(JSON.stringify(answer))} } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
}

describe('atlas run', { timeout: 60_000 }, () => {
  it('prints the preflight and starts nothing with --dry-run', () => {
    const s = seam()
    prepare(s)
    // Simulate a database from before the slice cache migration: a dry run
    // must not apply it.
    const db = new Database(join(s.workspace, '.atlas', 'graph.db'))
    db.exec('DROP TABLE slices; DELETE FROM schema_migrations WHERE version = 4')
    db.close()

    const stub = createRunnerStub()
    const result = runAsProcess(s, ['run', 'ontology', '--dry-run'], withRunner(s, stub))
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('ontology')
    expect(result.stdout).toContain('slices')
    expect(result.stdout).toContain('content-based')
    expect(result.stdout).toMatch(/files \d+\/\d+ {2}chars [\d,]+\/[\d,]+/)
    expect(existsSync(join(stub.dir, 'calls.jsonl'))).toBe(false)

    // Nothing was written: no migration, no run folder, no event log.
    const after = new Database(join(s.workspace, '.atlas', 'graph.db'))
    expect(after.prepare("SELECT 1 FROM sqlite_master WHERE name = 'slices'").get()).toBeUndefined()
    after.close()
    expect(existsSync(join(s.workspace, '.atlas', 'runs'))).toBe(false)
    expect(existsSync(join(s.workspace, 'registry', 'events.jsonl'))).toBe(false)
  })

  it('runs with --yes, writes one proposal per slice and logs every call', () => {
    const s = seam()
    prepare(s)
    const stub = createRunnerStub({ behaviour: VALID_ANSWER_BEHAVIOUR })
    const result = runAsProcess(s, ['run', 'ontology', '--yes'], withRunner(s, stub))
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('succeeded')

    const proposalsRoot = join(s.workspace, '.atlas', 'proposals', 'ontology')
    const runDirs = readdirSync(proposalsRoot)
    expect(runDirs).toHaveLength(1)
    expect(runDirs[0]).toMatch(/^run-/)
    expect(readdirSync(join(proposalsRoot, runDirs[0] ?? ''))).toEqual(['P-001.json'])
    const proposal = JSON.parse(
      readFileSync(join(proposalsRoot, runDirs[0] ?? '', 'P-001.json'), 'utf8'),
    ) as { kind: string; decision: string; types: Array<{ name: string }> }
    expect(proposal.kind).toBe('ontology')
    expect(proposal.decision).toBe('pending')
    expect(proposal.types[0]?.name).toBe('Screen')

    const events = readFileSync(join(s.workspace, 'registry', 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as { kind: string; subjectId: string; tokens?: { total?: number } },
      )
    expect(events.map((event) => event.kind)).toEqual(['run.started', 'swarm.call', 'run.finished'])
    expect(events[1]?.subjectId).toContain('ontology:agent-desk:')
    expect(events[1]?.tokens?.total).toBe(120)
  })

  it('skips cached slices on a second run and makes no CLI call for them', () => {
    const s = seam()
    prepare(s)
    const stub = createRunnerStub({ behaviour: VALID_ANSWER_BEHAVIOUR })
    const env = withRunner(s, stub)
    expect(runAsProcess(s, ['run', 'ontology', '--yes'], env).code).toBe(0)
    const callsAfterFirst = stub.calls().length
    expect(callsAfterFirst).toBeGreaterThan(0)

    const second = runAsProcess(s, ['run', 'ontology', '--yes'], env)
    expect(second.code, second.stderr).toBe(0)
    expect(second.stdout).toContain('cached')
    expect(stub.calls()).toHaveLength(callsAfterFirst)
  })

  it('answers --json with the same facts', () => {
    const s = seam()
    prepare(s)
    const stub = createRunnerStub({ behaviour: VALID_ANSWER_BEHAVIOUR })
    const result = runAsProcess(s, ['run', 'ontology', '--yes', '--json'], withRunner(s, stub))
    expect(result.code, result.stderr).toBe(0)
    // The preflight document comes first; the result is the last one.
    const payload = jsonDocuments(result.stdout).at(-1) as {
      outcome: string
      slices: number
      cached: number
      proposals: string[]
      tokensUsed: number
      failed: string[]
    }
    expect(payload.outcome).toBe('succeeded')
    expect(payload.slices).toBe(1)
    expect(payload.cached).toBe(0)
    expect(payload.proposals).toEqual(['P-001'])
    expect(payload.tokensUsed).toBe(120)
    expect(payload.failed).toEqual([])
  })

  it('prints the preflight and exits 2 without a terminal and without --yes', () => {
    const s = seam()
    prepare(s)
    const stub = createRunnerStub()
    const result = runAsProcess(s, ['run', 'ontology'], withRunner(s, stub))
    expect(result.code).toBe(2)
    expect(result.stdout).toContain('slices')
    expect(result.stderr).toContain('--yes')
    expect(result.stderr).toContain('--dry-run')
    expect(existsSync(join(stub.dir, 'calls.jsonl'))).toBe(false)
  })

  it('carries the error anatomy on a partial outcome, naming what a retry resumes', () => {
    const s = seam()
    prepare(s)
    const broken = `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: JSON.stringify({ types: 'broken' }) } }))
`
    const result = runAsProcess(
      s,
      ['run', 'ontology', '--yes'],
      withRunner(s, createRunnerStub({ behaviour: broken })),
    )
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('error ATLAS_RUN_PARTIAL')
    expect(result.stderr).toContain('why:')
    expect(result.stderr).toContain('fix:')
    expect(result.stderr).toContain('preserved:')
    expect(result.stderr).toContain('retry resumes')
    expect(result.stderr).toContain('ontology:agent-desk:')
  })

  it('answers the coded errors: an unknown override and no build', () => {
    const s = seam()
    prepare(s)
    const stub = createRunnerStub()

    const unknown = runAsProcess(
      s,
      ['run', 'ontology', '--dry-run', '--json', '--runner', 'nope'],
      withRunner(s, stub),
    )
    expect(unknown.code).toBe(1)
    expect(errorCode(unknown)).toBe('ATLAS_RUNNER_UNKNOWN')
    expect(unknown.stderr).toContain('nope')

    const fresh = seam()
    expect(
      runAsProcess(fresh, [
        'init',
        '--source',
        fresh.source,
        '--target',
        fresh.target,
        '--owner',
        'acme',
      ]).code,
    ).toBe(0)
    const noBuild = runAsProcess(
      fresh,
      ['run', 'ontology', '--dry-run', '--json'],
      withRunner(fresh, stub),
    )
    expect(noBuild.code).toBe(1)
    expect(errorCode(noBuild)).toBe('ATLAS_NO_BUILD')
  })

  it('needs no runner for --dry-run, and says which runner a real run would use', () => {
    const s = seam()
    prepare(s, s.env, 'hermes')
    const result = runAsProcess(s, ['run', 'ontology', '--dry-run'], withoutRunners(s))
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('runner      hermes (preferred, not installed)')
  })

  it('prints the preflight as the first JSON document, and only it for a dry run', () => {
    const s = seam()
    prepare(s)
    const stub = createRunnerStub({ behaviour: VALID_ANSWER_BEHAVIOUR })
    const env = withRunner(s, stub)

    const ran = runAsProcess(s, ['run', 'ontology', '--yes', '--json'], env)
    expect(ran.code, ran.stderr).toBe(0)
    const documents = jsonDocuments(ran.stdout)
    expect(documents).toHaveLength(2)
    expect(documents[0]).toMatchObject({ task: 'ontology', dryRun: false })
    expect(documents[0]).toHaveProperty('slices')
    expect(documents[1]).toMatchObject({ outcome: 'succeeded' })

    // The confirmation still applies without --yes, after the preflight.
    const unconfirmed = runAsProcess(s, ['run', 'ontology', '--json'], env)
    expect(unconfirmed.code).toBe(2)
    expect(jsonDocuments(unconfirmed.stdout)).toHaveLength(1)

    const dry = runAsProcess(s, ['run', 'ontology', '--dry-run', '--json'], env)
    expect(dry.code).toBe(0)
    const dryDocuments = jsonDocuments(dry.stdout)
    expect(dryDocuments).toHaveLength(1)
    expect(dryDocuments[0]).toMatchObject({ dryRun: true })
  })

  it('uses the workspace preferred runner and fails naming it when it is not installed', () => {
    const s = seam()
    prepare(s, s.env, 'hermes')
    // The workspace prefers hermes; only OpenCode is stubbed.
    const stub = createRunnerStub()
    const env = withoutRunner(withRunner(s, stub), 'hermes')
    const result = runAsProcess(s, ['run', 'ontology', '--yes', '--json'], env)
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; why: string; fix: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_RUNNER_UNAVAILABLE')
    expect(payload.error.message).toContain('hermes')
    expect(payload.error.message).toContain('preferred')
    expect(payload.error.fix).toContain('--runner')
    expect(payload.error.fix).toContain('preference')
    expect(payload.error.preserved).toContain('nothing was changed')
  })

  it('runs with the Hermes override and --model, and lands a job naming runner and model', () => {
    const s = seam()
    prepare(s)
    const answer = JSON.stringify({
      types: [{ name: 'Screen', definition: 'A product surface' }],
      relations: [{ name: 'renders', definition: 'A screen draws a panel' }],
      rationale: 'The GUI has screens.',
    })
    const stub = createRunnerStub({
      names: ['hermes'],
      behaviour: `
console.log(JSON.stringify({ type: 'text', timestamp: 1, text: ${JSON.stringify(answer)} }))
console.log(JSON.stringify({ type: 'result', timestamp: 2, session_id: 's', exit_code: 0, text: ${JSON.stringify(answer)}, tokens: { input: 100, output: 20, total: 120 } }))
`,
    })
    const result = runAsProcess(
      s,
      ['run', 'ontology', '--yes', '--runner', 'hermes', '--model', 'test-model'],
      withRunner(s, stub),
    )
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('hermes (--runner)')
    expect(result.stdout).toContain('test-model')
    expect(result.stdout).toContain('succeeded')

    const calls = stub.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.argv).toEqual([
      'chat',
      '--query-file',
      '-',
      '--format',
      'stream-json',
      '--model',
      'test-model',
    ])
    expect(calls[0]?.stdin).toContain('ontology')
    expect(calls[0]?.argv.join('\n')).not.toContain('ontology')

    // The run started event names the runner and the model.
    const events = readFileSync(join(s.workspace, 'registry', 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind: string; after?: Record<string, unknown> })
    const started = events.find((event) => event.kind === 'run.started')
    expect(started?.after?.runner).toBe('hermes')
    expect(started?.after?.model).toBe('test-model')

    // And the job record the Runs screen reads carries both.
    const jobs = new JobStore(join(s.workspace, '.atlas', DB_FILE))
    try {
      const swarm = jobs.list().filter((job) => job.type === 'swarm')
      expect(swarm).toHaveLength(1)
      expect(swarm[0]?.runner).toBe('hermes')
      expect(swarm[0]?.model).toBe('test-model')
      expect(swarm[0]?.state).toBe('succeeded')
      expect(swarm[0]?.startedBy).toBe('cli')
    } finally {
      jobs.close()
    }
  })
})

describe('atlas run in process', { timeout: 60_000 }, () => {
  it('prints the preflight as text and as JSON, and refuses without confirmation', async () => {
    const s = seam()
    prepare(s)
    const stub = createRunnerStub()
    const env = withRunner(s, stub)

    const text = await runInProcess(s, ['run', 'ontology', '--dry-run'], env)
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain('runner      opencode')

    const json = await runInProcess(s, ['run', 'ontology', '--dry-run', '--json'], env)
    expect(json.code).toBe(0)
    expect((JSON.parse(json.stdout) as { dryRun: boolean }).dryRun).toBe(true)

    // --only narrows the plan to one slice by key tail; a miss is a usage error.
    const plan = JSON.parse(json.stdout) as { sliceReports: Array<{ key: string }> }
    const tail = (plan.sliceReports[0]?.key ?? '').split(':').slice(2).join(':')
    expect(tail).not.toBe('')
    const only = await runInProcess(s, ['run', 'ontology', '--dry-run', '--only', tail], env)
    expect(only.code, only.stderr).toBe(0)
    expect(only.stdout).toContain('slices      1')
    const none = await runInProcess(
      s,
      ['run', 'ontology', '--dry-run', '--only', 'Screen/nope'],
      env,
    )
    expect(none.code).toBe(2)
    expect(none.stderr).toContain('No slice matches')

    const noConfirm = await runInProcess(s, ['run', 'ontology'], env)
    expect(noConfirm.code).toBe(2)

    const unknownTask = await runInProcess(s, ['run', 'bogus'], env)
    expect(unknownTask.code).toBe(2)

    const unimplemented = await runInProcess(s, ['run', 'all'], env)
    expect(unimplemented.code).toBe(1)
    expect(unimplemented.stderr).toContain('ATLAS_TASK_UNSUPPORTED')

    // Mining (ticket #14) is implemented: a dry run prints its preflight,
    // with the rejection exclusions and the no-porting note.
    const mining = await runInProcess(s, ['run', 'mining', '--dry-run', '--json'], env)
    expect(mining.code, mining.stderr).toBe(0)
    const miningPlan = JSON.parse(mining.stdout) as {
      task: string
      excludedRejected: number
      note: string
    }
    expect(miningPlan.task).toBe('mining')
    expect(miningPlan.excludedRejected).toBe(0)
    expect(miningPlan.note).toContain('starts no porting')

    const badConcurrency = await runInProcess(
      s,
      ['run', 'ontology', '--dry-run', '--concurrency', '99'],
      env,
    )
    expect(badConcurrency.code).toBe(2)

    const badFlag = await runInProcess(s, ['run', 'ontology', '--dry-run', '--nope'], env)
    expect(badFlag.code).toBe(2)
  })

  it('runs mining with --yes, writes a feature proposal and says acceptance starts no porting', async () => {
    const s = seam()
    prepare(s)
    const miningAnswer = {
      entries: [
        {
          tier: 'tier0',
          title: 'Ask questions',
          area: 'ask',
          sourceNodeIds: ['agent-desk:Capability/ask'],
          evidence: ['docs/ask.md:3'],
          confidence: 0.9,
        },
      ],
    }
    const behaviour = `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: ${JSON.stringify(JSON.stringify(miningAnswer))} } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
    const result = await runInProcess(
      s,
      ['run', 'mining', '--yes'],
      withRunner(s, createRunnerStub({ behaviour })),
    )
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('outcome     succeeded')
    expect(result.stdout).toContain('starts no porting')

    const proposalsRoot = join(s.workspace, '.atlas', 'proposals', 'feature')
    const runDirs = readdirSync(proposalsRoot)
    expect(runDirs).toHaveLength(1)
    expect(readdirSync(join(proposalsRoot, runDirs[0] ?? ''))).toEqual(['P-001.json'])
    const proposal = JSON.parse(
      readFileSync(join(proposalsRoot, runDirs[0] ?? '', 'P-001.json'), 'utf8'),
    ) as { kind: string; decision: string; content: { entries: Array<{ title: string }> } }
    expect(proposal.kind).toBe('feature')
    expect(proposal.decision).toBe('pending')
    expect(proposal.content.entries[0]?.title).toBe('Ask questions')
    // Mining writes proposals only: no registry item exists until Review accepts.
    expect(existsSync(join(s.workspace, 'registry', 'items'))).toBe(false)
  })

  it('runs mapping with --yes over seeded items and writes a ports_to proposal (ticket #18)', async () => {
    const s = seam()
    prepare(s)
    savePortItem(join(s.workspace, 'registry'), {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Hello capability',
      area: 'greeting',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/app.py'],
      links: [{ targetId: 'nexuus-bot:File/src/app.ts', parity: 'none', provenance: 'parsed' }],
      tickets: [],
    })
    const mappingAnswer = completeMappingAnswer('F-001')
    const behaviour = `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: ${JSON.stringify(JSON.stringify(mappingAnswer))} } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
    const dry = await runInProcess(
      s,
      ['run', 'mapping', '--dry-run', '--json'],
      withRunner(s, createRunnerStub({ behaviour })),
    )
    expect(dry.code, dry.stderr).toBe(0)
    const plan = JSON.parse(dry.stdout) as { task: string; excludedRejected: number }
    expect(plan.task).toBe('mapping')
    expect(plan.excludedRejected).toBe(0)

    const result = await runInProcess(
      s,
      ['run', 'mapping', '--yes'],
      withRunner(s, createRunnerStub({ behaviour })),
    )
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('outcome     succeeded')
    expect(result.stdout).toContain('no parity')
    const proposalsRoot = join(s.workspace, '.atlas', 'proposals', 'ports_to')
    const runDirs = readdirSync(proposalsRoot)
    expect(runDirs).toHaveLength(1)
    const proposal = JSON.parse(
      readFileSync(join(proposalsRoot, runDirs[0] ?? '', 'P-001.json'), 'utf8'),
    ) as { kind: string; decision: string; item: string }
    expect(proposal.kind).toBe('ports_to')
    expect(proposal.decision).toBe('pending')
    expect(proposal.item).toBe('F-001')
  })

  it('scopes mapping to one item with --item, through the same planning and accept flow (ticket #177)', async () => {
    const s = seam()
    prepare(s)
    const base = {
      schemaVersion: 1 as const,
      title: 'Hello capability',
      area: 'greeting',
      parity: 'none' as const,
      sourceNodeIds: ['agent-desk:File/src/app.py'],
      tickets: [],
    }
    savePortItem(join(s.workspace, 'registry'), {
      ...base,
      id: 'F-001',
      links: [{ targetId: 'nexuus-bot:File/src/app.ts', parity: 'none', provenance: 'parsed' }],
    })
    savePortItem(join(s.workspace, 'registry'), { ...base, id: 'F-002', links: [] })
    const mappingAnswer = completeMappingAnswer('F-001')
    const behaviour = `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: ${JSON.stringify(JSON.stringify(mappingAnswer))} } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
    const env = withRunner(s, createRunnerStub({ behaviour }))

    const dry = await runInProcess(
      s,
      ['run', 'mapping', '--item', 'F-002', '--dry-run', '--json'],
      env,
    )
    expect(dry.code, dry.stderr).toBe(0)
    const plan = JSON.parse(dry.stdout) as {
      task: string
      item?: string
      slices: number
      sliceReports: Array<{ key: string }>
    }
    expect(plan.task).toBe('mapping')
    expect(plan.item).toBe('F-002')
    expect(plan.slices).toBe(1)
    expect(plan.sliceReports.map((report) => report.key)).toEqual(['mapping:agent-desk:Item/F-002'])

    const result = await runInProcess(
      s,
      ['run', 'mapping', '--item', 'F-001', '--yes', '--json'],
      env,
    )
    expect(result.code, result.stderr).toBe(0)
    const payload = jsonDocuments(result.stdout).at(-1) as {
      task: string
      slices: number
      proposals: string[]
    }
    expect(payload.slices).toBe(1)
    expect(payload.proposals).toEqual(['P-001'])
    const proposalsRoot = join(s.workspace, '.atlas', 'proposals', 'ports_to')
    const runDirs = readdirSync(proposalsRoot)
    expect(runDirs).toHaveLength(1)
    const proposal = JSON.parse(
      readFileSync(join(proposalsRoot, runDirs[0] ?? '', 'P-001.json'), 'utf8'),
    ) as { kind: string; item: string }
    expect(proposal.kind).toBe('ports_to')
    expect(proposal.item).toBe('F-001')

    const unknown = await runInProcess(s, ['run', 'mapping', '--item', 'F-999', '--dry-run'], env)
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain('F-999')
    expect(unknown.stderr).toContain('ATLAS_USAGE')

    const onlyToo = await runInProcess(
      s,
      ['run', 'mapping', '--item', 'F-001', '--only', 'Item/F-001', '--dry-run'],
      env,
    )
    expect(onlyToo.code).toBe(2)
    expect(onlyToo.stderr).toContain('--only')
    expect(onlyToo.stderr).toContain('--item')
  })

  it('re-attempts a mapping slice fresh after its proposal is rejected, then caches again (ticket #183)', async () => {
    const s = seam()
    prepare(s)
    savePortItem(join(s.workspace, 'registry'), {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Hello capability',
      area: 'greeting',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/app.py'],
      links: [{ targetId: 'nexuus-bot:File/src/app.ts', parity: 'none', provenance: 'parsed' }],
      tickets: [],
    })
    // Each fresh call proposes all four tiers with fresh pointers, so no
    // rejected entry is re-proposed and the fresh answer still builds a
    // complete proposal across both rejection cycles below.
    const behaviour = `
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length
const entry = (tier) => ({
  tier,
  outcome: 'matched',
  sourcePointer: 'src/app.py:' + (((calls - 1) % 2) + 1),
  targetPointer: 'src/app.ts:' + (((calls - 1) % 3) + 1),
  evidence: ['src/app.py:1'],
})
const answer = JSON.stringify({ itemId: 'F-001', conformance: [entry('tier0'), entry('tier1'), entry('tier2'), entry('tier3')] })
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
    const stub = createRunnerStub({ behaviour })
    const env = withRunner(s, stub)

    const first = await runInProcess(
      s,
      ['run', 'mapping', '--item', 'F-001', '--yes', '--json'],
      env,
    )
    expect(first.code, first.stderr).toBe(0)
    const firstPayload = jsonDocuments(first.stdout).at(-1) as {
      runId: string
      proposals: string[]
      tokensUsed: number
      sliceResults: Array<{ state: string; digest: string }>
    }
    expect(firstPayload.proposals).toEqual(['P-001'])
    expect(firstPayload.tokensUsed).toBe(15)
    expect(stub.calls()).toHaveLength(1)

    decideProposal(
      {
        cacheDir: join(s.workspace, '.atlas'),
        registryDir: join(s.workspace, 'registry'),
        eventLog: new EventLog(join(s.workspace, 'registry', 'events.jsonl')),
      },
      `${firstPayload.runId}/P-001`,
      { action: 'reject', reason: 'wrong twin pointer' },
    )

    const dry = await runInProcess(
      s,
      ['run', 'mapping', '--item', 'F-001', '--dry-run', '--json'],
      env,
    )
    expect(dry.code, dry.stderr).toBe(0)
    const dryPlan = JSON.parse(dry.stdout) as { cached: number; toRun: number }
    expect(dryPlan.cached).toBe(0)
    expect(dryPlan.toRun).toBe(1)

    const second = await runInProcess(
      s,
      ['run', 'mapping', '--item', 'F-001', '--yes', '--json'],
      env,
    )
    expect(second.code, second.stderr).toBe(0)
    const secondPayload = jsonDocuments(second.stdout).at(-1) as {
      runId: string
      proposals: string[]
      tokensUsed: number
      sliceResults: Array<{ state: string; attempts: number; tokensUsed: number; digest: string }>
    }
    expect(secondPayload.sliceResults[0]?.state).toBe('succeeded')
    expect(secondPayload.sliceResults[0]?.attempts).toBe(1)
    // The rejection busts reuse, never the digest: the fresh attempt plans
    // the same slice the cached one did.
    expect(secondPayload.sliceResults[0]?.digest).toBe(firstPayload.sliceResults[0]?.digest)
    expect(secondPayload.proposals).toEqual(['P-001'])
    expect(secondPayload.tokensUsed).toBe(15)
    expect(stub.calls()).toHaveLength(2)

    const third = await runInProcess(
      s,
      ['run', 'mapping', '--item', 'F-001', '--yes', '--json'],
      env,
    )
    expect(third.code, third.stderr).toBe(0)
    const thirdPayload = jsonDocuments(third.stdout).at(-1) as {
      runId: string
      cached: number
      proposals: string[]
      tokensUsed: number
      sliceResults: Array<{
        state: string
        attempts: number
        proposalId?: string
        originRunId?: string
      }>
    }
    expect(thirdPayload.cached).toBe(1)
    expect(thirdPayload.sliceResults[0]?.state).toBe('cached')
    expect(thirdPayload.sliceResults[0]?.attempts).toBe(0)
    // A cached hit names the full origin key of the proposal it serves:
    // bare P-001 under this run would name a proposal this run never wrote.
    expect(thirdPayload.sliceResults[0]?.proposalId).toBe('P-001')
    expect(thirdPayload.sliceResults[0]?.originRunId).toBe(secondPayload.runId)
    expect(thirdPayload.runId).not.toBe(secondPayload.runId)
    expect(thirdPayload.proposals).toEqual([`${secondPayload.runId}/P-001`])
    expect(thirdPayload.tokensUsed).toBe(0)
    expect(stub.calls()).toHaveLength(2)

    // A second rejection cycle busts again: the origin proposal the cached
    // run served is rejected, and the next run attempts fresh once more.
    decideProposal(
      {
        cacheDir: join(s.workspace, '.atlas'),
        registryDir: join(s.workspace, 'registry'),
        eventLog: new EventLog(join(s.workspace, 'registry', 'events.jsonl')),
      },
      `${secondPayload.runId}/P-001`,
      { action: 'reject', reason: 'still the wrong twin' },
    )
    const fourth = await runInProcess(
      s,
      ['run', 'mapping', '--item', 'F-001', '--yes', '--json'],
      env,
    )
    expect(fourth.code, fourth.stderr).toBe(0)
    const fourthPayload = jsonDocuments(fourth.stdout).at(-1) as {
      runId: string
      proposals: string[]
      tokensUsed: number
      sliceResults: Array<{ state: string; attempts: number; originRunId?: string }>
    }
    expect(fourthPayload.sliceResults[0]?.state).toBe('succeeded')
    expect(fourthPayload.sliceResults[0]?.attempts).toBe(1)
    expect(fourthPayload.sliceResults[0]?.originRunId).toBeUndefined()
    expect(fourthPayload.proposals).toEqual(['P-001'])
    expect(fourthPayload.tokensUsed).toBe(15)
    expect(stub.calls()).toHaveLength(3)

    const fifth = await runInProcess(
      s,
      ['run', 'mapping', '--item', 'F-001', '--yes', '--json'],
      env,
    )
    expect(fifth.code, fifth.stderr).toBe(0)
    const fifthPayload = jsonDocuments(fifth.stdout).at(-1) as {
      cached: number
      proposals: string[]
      tokensUsed: number
      sliceResults: Array<{ state: string; proposalId?: string; originRunId?: string }>
    }
    expect(fifthPayload.cached).toBe(1)
    expect(fifthPayload.sliceResults[0]?.state).toBe('cached')
    expect(fifthPayload.sliceResults[0]?.proposalId).toBe('P-001')
    expect(fifthPayload.sliceResults[0]?.originRunId).toBe(fourthPayload.runId)
    expect(fifthPayload.proposals).toEqual([`${fourthPayload.runId}/P-001`])
    expect(fifthPayload.tokensUsed).toBe(0)
    expect(stub.calls()).toHaveLength(3)
  })

  it('refuses a fresh mapping answer whose rejected entries leave an incomplete proposal (issue #189)', async () => {
    const s = seam()
    prepare(s)
    savePortItem(join(s.workspace, 'registry'), {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Hello capability',
      area: 'greeting',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/app.py'],
      links: [{ targetId: 'nexuus-bot:File/src/app.ts', parity: 'none', provenance: 'parsed' }],
      tickets: [],
    })
    const mappingAnswer = completeMappingAnswer('F-001')
    const behaviour = `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: ${JSON.stringify(JSON.stringify(mappingAnswer))} } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
    const stub = createRunnerStub({ behaviour })
    const env = withRunner(s, stub)
    const first = await runInProcess(
      s,
      ['run', 'mapping', '--item', 'F-001', '--yes', '--json'],
      env,
    )
    expect(first.code, first.stderr).toBe(0)
    const firstPayload = jsonDocuments(first.stdout).at(-1) as {
      runId: string
      proposals: string[]
    }
    expect(firstPayload.proposals).toEqual(['P-001'])
    decideProposal(
      {
        cacheDir: join(s.workspace, '.atlas'),
        registryDir: join(s.workspace, 'registry'),
        eventLog: new EventLog(join(s.workspace, 'registry', 'events.jsonl')),
      },
      `${firstPayload.runId}/P-001`,
      { action: 'reject', reason: 'wrong twin pointer' },
    )

    const second = await runInProcess(
      s,
      ['run', 'mapping', '--item', 'F-001', '--yes', '--json'],
      env,
    )
    expect(second.code).toBe(1)
    const secondPayload = jsonDocuments(second.stdout).at(-1) as {
      runId: string
      outcome: string
      proposals: string[]
      failed: string[]
      sliceResults: Array<{
        state: string
        attempts: number
        proposalId?: string
        reason?: string
      }>
    }
    expect(secondPayload.outcome).toBe('partial')
    expect(secondPayload.proposals).toEqual([])
    expect(secondPayload.failed).toEqual(['mapping:agent-desk:Item/F-001'])
    expect(secondPayload.sliceResults[0]?.state).toBe('failed')
    expect(secondPayload.sliceResults[0]?.attempts).toBe(2)
    expect(secondPayload.sliceResults[0]?.proposalId).toBeUndefined()
    expect(secondPayload.sliceResults[0]?.reason).toBe(
      'ATLAS_RUNNER_OUTPUT_INVALID: mapping answer refused: missing tiers: tier2',
    )
    expect(
      existsSync(join(s.workspace, '.atlas', 'proposals', 'ports_to', secondPayload.runId)),
    ).toBe(false)
    expect(stub.calls()).toHaveLength(3)
  })

  it('re-attempts only the rejected slice on a whole-graph rerun after a per-item rejection (ticket #183)', async () => {
    const s = seam()
    prepare(s)
    const base = {
      schemaVersion: 1 as const,
      title: 'Hello capability',
      area: 'greeting',
      parity: 'none' as const,
      sourceNodeIds: ['agent-desk:File/src/app.py'],
      tickets: [],
    }
    savePortItem(join(s.workspace, 'registry'), {
      ...base,
      id: 'F-001',
      links: [{ targetId: 'nexuus-bot:File/src/app.ts', parity: 'none', provenance: 'parsed' }],
    })
    savePortItem(join(s.workspace, 'registry'), { ...base, id: 'F-002', links: [] })
    const behaviour = `
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length
const bundle = JSON.parse(stdin)
const itemId = /:Item\\/(.+)$/.exec(bundle.slice)?.[1] ?? 'F-001'
const entry = (tier) => ({
  tier,
  outcome: 'matched',
  sourcePointer: 'src/app.py:' + (((calls - 1) % 2) + 1),
  targetPointer: 'src/app.ts:' + (((calls - 1) % 3) + 1),
  evidence: ['src/app.py:1'],
})
const answer = JSON.stringify({ itemId, conformance: [entry('tier0'), entry('tier1'), entry('tier2'), entry('tier3')] })
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
    const stub = createRunnerStub({ behaviour })
    const env = withRunner(s, stub)
    const byKey = (payload: { sliceResults: Array<Record<string, unknown>> }, key: string) =>
      payload.sliceResults.find((slice) => slice.key === key)

    const first = await runInProcess(s, ['run', 'mapping', '--yes', '--json'], env)
    expect(first.code, first.stderr).toBe(0)
    const firstPayload = jsonDocuments(first.stdout).at(-1) as {
      runId: string
      sliceResults: Array<{ key: string; state: string; digest: string }>
    }
    expect(firstPayload.sliceResults.map((slice) => slice.state)).toEqual([
      'succeeded',
      'succeeded',
    ])
    expect(stub.calls()).toHaveLength(2)

    decideProposal(
      {
        cacheDir: join(s.workspace, '.atlas'),
        registryDir: join(s.workspace, 'registry'),
        eventLog: new EventLog(join(s.workspace, 'registry', 'events.jsonl')),
      },
      `${firstPayload.runId}/P-001`,
      { action: 'reject', reason: 'wrong twin pointer' },
    )

    const second = await runInProcess(s, ['run', 'mapping', '--yes', '--json'], env)
    expect(second.code, second.stderr).toBe(0)
    const secondPayload = jsonDocuments(second.stdout).at(-1) as {
      cached: number
      sliceResults: Array<{
        key: string
        state: string
        attempts: number
        tokensUsed: number
        digest: string
      }>
    }
    const rejected = byKey(secondPayload, 'mapping:agent-desk:Item/F-001')
    const untouched = byKey(secondPayload, 'mapping:agent-desk:Item/F-002')
    expect(rejected?.state).toBe('succeeded')
    expect(rejected?.attempts).toBe(1)
    expect(rejected?.tokensUsed).toBe(15)
    expect(rejected?.digest).toBe(byKey(firstPayload, 'mapping:agent-desk:Item/F-001')?.digest)
    expect(untouched?.state).toBe('cached')
    expect(untouched?.attempts).toBe(0)
    expect(untouched?.tokensUsed).toBe(0)
    expect(secondPayload.cached).toBe(1)
    expect(stub.calls()).toHaveLength(3)
  })

  it('names the full origin proposal key on a cached hit, in text and JSON (ticket #183 review)', async () => {
    const s = seam()
    prepare(s)
    const stub = createRunnerStub({ behaviour: VALID_ANSWER_BEHAVIOUR })
    const env = withRunner(s, stub)

    const first = await runInProcess(s, ['run', 'ontology', '--yes', '--json'], env)
    expect(first.code, first.stderr).toBe(0)
    const firstPayload = jsonDocuments(first.stdout).at(-1) as {
      runId: string
      proposals: string[]
    }
    expect(firstPayload.proposals).toEqual(['P-001'])
    const originRunId = firstPayload.runId
    expect(stub.calls()).toHaveLength(1)

    const second = await runInProcess(s, ['run', 'ontology', '--yes'], env)
    expect(second.code, second.stderr).toBe(0)
    expect(second.stdout).toContain(`proposals   ${originRunId}/P-001`)
    expect(second.stdout).not.toContain('proposals   P-001')
    expect(stub.calls()).toHaveLength(1)

    const third = await runInProcess(s, ['run', 'ontology', '--yes', '--json'], env)
    expect(third.code, third.stderr).toBe(0)
    const thirdPayload = jsonDocuments(third.stdout).at(-1) as {
      runId: string
      proposals: string[]
      sliceResults: Array<{ state: string; proposalId?: string; originRunId?: string }>
    }
    expect(thirdPayload.runId).not.toBe(originRunId)
    expect(thirdPayload.sliceResults[0]?.state).toBe('cached')
    expect(thirdPayload.sliceResults[0]?.proposalId).toBe('P-001')
    expect(thirdPayload.sliceResults[0]?.originRunId).toBe(originRunId)
    expect(thirdPayload.proposals).toEqual([`${originRunId}/P-001`])
    expect(stub.calls()).toHaveLength(1)
  })

  it('prints the advisor preflight naming task, item, module and criteria revision, and writes nothing on a dry run (ticket #142)', async () => {
    const s = seam()
    prepare(s)
    seedAdvisorItem(s)
    const stub = createRunnerStub()
    const env = withRunner(s, stub)

    const text = await runInProcess(s, ['run', 'advisor', '--item', 'F-001', '--dry-run'], env)
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain('run         advisor')
    expect(text.stdout).toContain('F-001')
    expect(text.stdout).toContain('module      src')
    expect(text.stdout).toContain('criteria    revision 1')
    expect(text.stdout).toContain('runner      opencode')
    expect(text.stdout).toMatch(/estimate\s+[\d,]+ tokens/)
    expect(text.stdout).toContain('Module/src')

    const json = await runInProcess(
      s,
      ['run', 'advisor', '--item', 'F-001', '--dry-run', '--json'],
      env,
    )
    expect(json.code, json.stderr).toBe(0)
    expect(JSON.parse(json.stdout)).toMatchObject({
      task: 'advisor',
      item: 'F-001',
      module: 'src',
      criteriaRevision: 1,
      slices: 1,
      dryRun: true,
    })

    // A dry run only reads: no runner call, no run folder, no event log, no proposal.
    expect(existsSync(join(stub.dir, 'calls.jsonl'))).toBe(false)
    expect(existsSync(join(s.workspace, '.atlas', 'runs'))).toBe(false)
    expect(existsSync(join(s.workspace, 'registry', 'events.jsonl'))).toBe(false)
    expect(existsSync(join(s.workspace, '.atlas', 'proposals', 'advisor'))).toBe(false)
  })

  it('works on an item with no criteria yet at revision 0, matching the pre-port advisor machinery', async () => {
    const s = seam()
    prepare(s)
    seedAdvisorItem(s, false)
    const json = await runInProcess(
      s,
      ['run', 'advisor', '--item', 'F-001', '--dry-run', '--json'],
      withRunner(s, createRunnerStub()),
    )
    expect(json.code, json.stderr).toBe(0)
    expect(JSON.parse(json.stdout)).toMatchObject({
      task: 'advisor',
      item: 'F-001',
      criteriaRevision: 0,
    })
  })

  it('runs advisor with --yes through a stub runner, writes the advisor proposal and logs the call', async () => {
    const s = seam()
    prepare(s)
    seedAdvisorItem(s)
    const advisorAnswer = {
      notes: [
        {
          id: 'note-1',
          text: 'Watch the greeting format: callers may match on it exactly',
          evidence: ['src/app.py'],
        },
      ],
    }
    const behaviour = `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: ${JSON.stringify(JSON.stringify(advisorAnswer))} } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 40, output: 10 } } }))
`
    const stub = createRunnerStub({ behaviour })
    const result = await runInProcess(
      s,
      ['run', 'advisor', '--item', 'F-001', '--yes', '--json'],
      withRunner(s, stub),
    )
    expect(result.code, result.stderr).toBe(0)
    const payload = jsonDocuments(result.stdout).at(-1) as {
      task: string
      outcome: string
      item: string
      module: string
      criteriaRevision: number
      proposals: string[]
    }
    expect(payload.task).toBe('advisor')
    expect(payload.outcome).toBe('succeeded')
    expect(payload.item).toBe('F-001')
    expect(payload.module).toBe('src')
    expect(payload.criteriaRevision).toBe(1)
    expect(payload.proposals).toEqual(['P-001'])
    expect(result.stdout).toContain('attach its notes')

    // The bundle arrived on stdin, scoped to the item module only.
    const calls = stub.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.argv.join('\n')).not.toContain('advisor')
    const bundle = JSON.parse(calls[0]?.stdin ?? '') as {
      task: string
      item: string
      module: string
      content: Array<{ path: string }>
    }
    expect(bundle.task).toBe('advisor')
    expect(bundle.item).toBe('F-001')
    expect(bundle.module).toBe('src')
    expect(bundle.content.map((file) => file.path)).toEqual(['src/app.py'])

    const proposalsRoot = join(s.workspace, '.atlas', 'proposals', 'advisor')
    const runDirs = readdirSync(proposalsRoot)
    expect(runDirs).toHaveLength(1)
    expect(readdirSync(join(proposalsRoot, runDirs[0] ?? ''))).toEqual(['P-001.json'])
    const proposal = JSON.parse(
      readFileSync(join(proposalsRoot, runDirs[0] ?? '', 'P-001.json'), 'utf8'),
    ) as {
      kind: string
      decision: string
      item: string
      module: string
      notes: Array<{ id: string; text: string }>
    }
    expect(proposal.kind).toBe('advisor')
    expect(proposal.decision).toBe('pending')
    expect(proposal.item).toBe('F-001')
    expect(proposal.module).toBe('src')
    expect(proposal.notes[0]?.id).toBe('note-1')
    expect(proposal.notes[0]?.text).toContain('greeting format')

    const events = readFileSync(join(s.workspace, 'registry', 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind: string; subjectId: string })
    expect(events.map((event) => event.kind)).toEqual(['run.started', 'swarm.call', 'run.finished'])
    expect(events[1]?.subjectId).toBe('advisor:agent-desk:Module/src')
  })

  it('refuses a missing or unknown --item, --item on another task, and --only on advisor, all as usage errors', async () => {
    const s = seam()
    prepare(s)
    seedAdvisorItem(s)
    const env = withRunner(s, createRunnerStub())

    const missing = await runInProcess(s, ['run', 'advisor', '--dry-run'], env)
    expect(missing.code).toBe(2)
    expect(missing.stderr).toContain('--item')
    expect(missing.stderr).toContain('ATLAS_USAGE')

    const unknown = await runInProcess(s, ['run', 'advisor', '--item', 'F-999', '--dry-run'], env)
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain('F-999')
    expect(unknown.stderr).toContain('ATLAS_USAGE')

    const onOntology = await runInProcess(
      s,
      ['run', 'ontology', '--item', 'F-001', '--dry-run'],
      env,
    )
    expect(onOntology.code).toBe(2)
    expect(onOntology.stderr).toContain('--item')

    const onlyOnAdvisor = await runInProcess(
      s,
      ['run', 'advisor', '--item', 'F-001', '--only', 'Module/src', '--dry-run'],
      env,
    )
    expect(onlyOnAdvisor.code).toBe(2)
    expect(onlyOnAdvisor.stderr).toContain('--only')
    expect(onlyOnAdvisor.stderr).toContain('--item')
  })

  it('refuses an item citing no readable source file', async () => {
    const s = seam()
    prepare(s)
    savePortItem(join(s.workspace, 'registry'), {
      schemaVersion: 1,
      id: 'F-002',
      title: 'Empty capability',
      area: 'greeting',
      parity: 'none',
      sourceNodeIds: [],
      links: [],
      tickets: [],
    })
    const result = await runInProcess(
      s,
      ['run', 'advisor', '--item', 'F-002', '--dry-run'],
      withRunner(s, createRunnerStub()),
    )
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('F-002')
    expect(result.stderr).toContain('no readable source file')
  })

  it('refuses an item whose files span more than one module', async () => {
    const s = seam()
    writeFileSync(join(s.source, 'top.py'), 'TOP = 1\n')
    git(s.source, 'add', '-A')
    git(s.source, 'commit', '-q', '-m', 'top level module')
    prepare(s)
    savePortItem(join(s.workspace, 'registry'), {
      schemaVersion: 1,
      id: 'F-003',
      title: 'Two module capability',
      area: 'greeting',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/app.py', 'agent-desk:File/top.py'],
      links: [],
      tickets: [],
    })
    const result = await runInProcess(
      s,
      ['run', 'advisor', '--item', 'F-003', '--dry-run'],
      withRunner(s, createRunnerStub()),
    )
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('F-003')
    expect(result.stderr).toContain('more than one module')
  })

  it('runs in process with --yes and prints each settled slice', async () => {
    const s = seam()
    prepare(s)
    const stub = createRunnerStub({ behaviour: VALID_ANSWER_BEHAVIOUR })
    const result = await runInProcess(s, ['run', 'ontology', '--yes'], withRunner(s, stub))
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('slice 1 of 1')
    expect(result.stdout).toContain('outcome     succeeded')
  })

  it('prints the criteria-draft preflight naming task, item, module and job sheet, and writes nothing on a dry run (ticket #203)', async () => {
    const s = seam()
    prepare(s)
    seedCriteriaItem(s)
    const stub = createRunnerStub()
    const env = withRunner(s, stub)

    const text = await runInProcess(
      s,
      ['run', 'criteria-draft', '--item', 'F-001', '--dry-run'],
      env,
    )
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain('run         criteria-draft')
    expect(text.stdout).toContain('F-001')
    expect(text.stdout).toContain('module      src')
    expect(text.stdout).toContain('job sheet   revision')
    expect(text.stdout).toContain('tier maps')
    expect(text.stdout).toContain('no criteria approval')

    const json = await runInProcess(
      s,
      ['run', 'criteria-draft', '--item', 'F-001', '--dry-run', '--json'],
      env,
    )
    expect(json.code, json.stderr).toBe(0)
    expect(JSON.parse(json.stdout)).toMatchObject({
      task: 'criteria-draft',
      item: 'F-001',
      items: ['F-001'],
      module: 'src',
      jobSheetRevision: 1,
      criteriaRevision: 0,
      slices: 1,
      dryRun: true,
    })

    expect(existsSync(join(stub.dir, 'calls.jsonl'))).toBe(false)
    expect(existsSync(join(s.workspace, '.atlas', 'runs'))).toBe(false)
    expect(existsSync(join(s.workspace, 'registry', 'events.jsonl'))).toBe(false)
    expect(existsSync(join(s.workspace, '.atlas', 'proposals', 'criteria'))).toBe(false)
  })

  it('runs criteria-draft with --yes, writes a criteria proposal, logs tokens and accepts in Review without approving criteria', async () => {
    const s = seam()
    prepare(s)
    seedCriteriaItem(s)
    const stub = createRunnerStub({ behaviour: criteriaBehaviour(criteriaAnswer()) })
    const env = withRunner(s, stub)

    const result = await runInProcess(
      s,
      ['run', 'criteria-draft', '--item', 'F-001', '--yes', '--model', 'test-model'],
      env,
    )
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('outcome     succeeded')
    expect(result.stdout).toContain('no criteria, converts no advisor notes')
    expect(result.stdout).toContain('test-model')

    const calls = stub.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.cwd.replace(/\\/g, '/')).toContain('/.atlas/runs/')
    expect(calls[0]?.argv.join('\n')).not.toContain('criteria-draft')
    const config = JSON.parse(calls[0]?.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
      permissions: Array<{ action: string; effect: string }>
    }
    expect(config.permissions).toEqual(
      expect.arrayContaining([
        { action: 'edit', resource: '*', effect: 'deny' },
        { action: 'shell', resource: '*', effect: 'deny' },
      ]),
    )
    const bundle = JSON.parse(calls[0]?.stdin ?? '') as {
      task: string
      item: string
      module: string
      content: Array<{ path: string }>
      jobSheet: { itemId: string }
      tierPointers: Array<{ pointer: string }>
      nodeIndex: { ids: string[] }
      instruction: string
    }
    expect(bundle.task).toBe('criteria-draft')
    expect(bundle.item).toBe('F-001')
    expect(bundle.module).toBe('src')
    expect(bundle.jobSheet.itemId).toBe('F-001')
    expect(bundle.tierPointers[0]?.pointer).toBe('agent-desk:src/app.py:1')
    expect(bundle.nodeIndex.ids).toContain('agent-desk:File/src/app.py')
    expect(bundle.content.map((file) => file.path)).toEqual(['src/app.py'])
    expect(bundle.instruction).toContain('F-001')

    const proposalsRoot = join(s.workspace, '.atlas', 'proposals', 'criteria')
    const runDirs = readdirSync(proposalsRoot)
    expect(runDirs).toHaveLength(1)
    expect(readdirSync(join(proposalsRoot, runDirs[0] ?? ''))).toEqual(['P-001.json'])
    const proposal = JSON.parse(
      readFileSync(join(proposalsRoot, runDirs[0] ?? '', 'P-001.json'), 'utf8'),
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

    const events = readFileSync(join(s.workspace, 'registry', 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as { kind: string; subjectId: string; tokens?: { total?: number } },
      )
    expect(events.map((event) => event.kind)).toEqual(['run.started', 'swarm.call', 'run.finished'])
    expect(events[1]?.subjectId).toBe('criteria-draft:agent-desk:Item/F-001')
    expect(events[1]?.tokens?.total).toBe(15)

    const accepted = decideProposal(
      {
        cacheDir: join(s.workspace, '.atlas'),
        registryDir: join(s.workspace, 'registry'),
        eventLog: new EventLog(join(s.workspace, 'registry', 'events.jsonl')),
      },
      `${runDirs[0]}/P-001`,
      { action: 'accept' },
    )
    expect(accepted).toMatchObject({
      decision: 'accepted',
      criteriaDrafted: { itemId: 'F-001', revision: 1 },
    })
    const item = findPortItem(join(s.workspace, 'registry'), 'F-001')
    expect(item?.criteria?.revision).toBe(1)
    expect(item?.criteria?.entries).toHaveLength(1)
    expect(item?.criteria?.entries[0]?.id).toBe('criterion-1')
    expect(item?.criteria?.entries[0]?.evidence).toEqual(['src/app.py:1'])
    expect(item?.criteria?.approval).toBeUndefined()
    expect(item?.criteria?.advisorNotes).toEqual([])
    const gate = criteriaGate(item?.criteria)
    expect(gate.passes).toBe(false)
    expect(gate.blockers.join(' ')).toContain('not approved by the owner')
    expect(existsSync(join(s.workspace, 'registry', 'queue.json'))).toBe(false)

    const afterAccept = readFileSync(join(s.workspace, 'registry', 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { kind: string }).kind)
    expect(afterAccept).toEqual([
      'run.started',
      'swarm.call',
      'run.finished',
      'review.accepted',
      'criteria.drafted',
    ])

    const again = decideProposal(
      {
        cacheDir: join(s.workspace, '.atlas'),
        registryDir: join(s.workspace, 'registry'),
        eventLog: new EventLog(join(s.workspace, 'registry', 'events.jsonl')),
      },
      `${runDirs[0]}/P-001`,
      { action: 'accept' },
    )
    expect(again.criteriaDrafted).toEqual({ itemId: 'F-001', revision: 1 })
    expect(findPortItem(join(s.workspace, 'registry'), 'F-001')?.criteria?.revision).toBe(1)
  })

  it('retries a criteria-draft schema failure once at the CLI seam and records both calls', async () => {
    const s = seam()
    prepare(s)
    seedCriteriaItem(s)
    const behaviour = `
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length
const answer = calls === 1
  ? JSON.stringify({ entries: [] })
  : JSON.stringify(${JSON.stringify(criteriaAnswer())})
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
    const stub = createRunnerStub({ behaviour })
    const result = await runInProcess(
      s,
      ['run', 'criteria-draft', '--item', 'F-001', '--yes', '--json'],
      withRunner(s, stub),
    )
    expect(result.code, result.stderr).toBe(0)
    const payload = jsonDocuments(result.stdout).at(-1) as {
      outcome: string
      tokensUsed: number
      sliceResults: Array<{ attempts: number; state: string }>
    }
    expect(payload.outcome).toBe('succeeded')
    expect(payload.tokensUsed).toBe(30)
    expect(payload.sliceResults[0]?.attempts).toBe(2)
    expect(stub.calls()).toHaveLength(2)
    const events = readFileSync(join(s.workspace, 'registry', 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { kind: string }).kind)
    expect(events).toEqual(['run.started', 'swarm.call', 'swarm.call', 'run.finished'])
  })

  it('skips a cached criteria-draft slice on a second run and makes no CLI call', async () => {
    const s = seam()
    prepare(s)
    seedCriteriaItem(s)
    const stub = createRunnerStub({ behaviour: criteriaBehaviour(criteriaAnswer()) })
    const env = withRunner(s, stub)
    expect(
      (await runInProcess(s, ['run', 'criteria-draft', '--item', 'F-001', '--yes'], env)).code,
    ).toBe(0)
    expect(stub.calls()).toHaveLength(1)
    const second = await runInProcess(
      s,
      ['run', 'criteria-draft', '--item', 'F-001', '--yes', '--json'],
      env,
    )
    expect(second.code, second.stderr).toBe(0)
    const payload = jsonDocuments(second.stdout).at(-1) as {
      cached: number
      tokensUsed: number
      sliceResults: Array<{ state: string; attempts: number }>
    }
    expect(payload.cached).toBe(1)
    expect(payload.tokensUsed).toBe(0)
    expect(payload.sliceResults[0]?.state).toBe('cached')
    expect(payload.sliceResults[0]?.attempts).toBe(0)
    expect(stub.calls()).toHaveLength(1)
  })

  it('scopes criteria-draft with --item and refuses unknown, empty and misflagged items', async () => {
    const s = seam()
    prepare(s)
    seedCriteriaItem(s, 'F-001')
    seedCriteriaItem(s, 'F-002')
    const env = withRunner(s, createRunnerStub({ behaviour: criteriaBehaviour(criteriaAnswer()) }))

    const whole = await runInProcess(s, ['run', 'criteria-draft', '--dry-run', '--json'], env)
    expect(whole.code, whole.stderr).toBe(0)
    const wholePlan = JSON.parse(whole.stdout) as {
      task: string
      slices: number
      sliceReports: Array<{ key: string }>
    }
    expect(wholePlan.task).toBe('criteria-draft')
    expect(wholePlan.slices).toBe(2)
    expect(wholePlan.sliceReports.map((report) => report.key)).toEqual([
      'criteria-draft:agent-desk:Item/F-001',
      'criteria-draft:agent-desk:Item/F-002',
    ])

    const scoped = await runInProcess(
      s,
      ['run', 'criteria-draft', '--item', 'F-002', '--dry-run', '--json'],
      env,
    )
    expect(scoped.code, scoped.stderr).toBe(0)
    const scopedPlan = JSON.parse(scoped.stdout) as {
      item: string
      slices: number
      sliceReports: Array<{ key: string }>
    }
    expect(scopedPlan.item).toBe('F-002')
    expect(scopedPlan.slices).toBe(1)
    expect(scopedPlan.sliceReports.map((report) => report.key)).toEqual([
      'criteria-draft:agent-desk:Item/F-002',
    ])

    const unknown = await runInProcess(
      s,
      ['run', 'criteria-draft', '--item', 'F-999', '--dry-run'],
      env,
    )
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain('F-999')
    expect(unknown.stderr).toContain('ATLAS_USAGE')

    seedCriteriaItem(s, 'F-003', { sourceNodeIds: [] })
    const empty = await runInProcess(
      s,
      ['run', 'criteria-draft', '--item', 'F-003', '--dry-run'],
      env,
    )
    expect(empty.code).toBe(2)
    expect(empty.stderr).toContain('F-003')
    expect(empty.stderr).toContain('no readable source file')

    const onlyToo = await runInProcess(
      s,
      ['run', 'criteria-draft', '--item', 'F-001', '--only', 'Item/F-001', '--dry-run'],
      env,
    )
    expect(onlyToo.code).toBe(2)
    expect(onlyToo.stderr).toContain('--only')
    expect(onlyToo.stderr).toContain('--item')

    const onOther = await runInProcess(s, ['run', 'ontology', '--item', 'F-001', '--dry-run'], env)
    expect(onOther.code).toBe(2)
    expect(onOther.stderr).toContain('--item')
  })

  it('saves an accepted criteria draft over existing criteria without approving it or converting advisor notes', async () => {
    const s = seam()
    prepare(s)
    seedCriteriaItem(s, 'F-001', {
      criteria: {
        revision: 1,
        entries: [
          {
            id: 'old-check',
            tier: 'tier2',
            currentBehaviour: 'old behaviour',
            expectedBehaviour: 'old behaviour',
            evidence: ['src/app.py:1'],
          },
        ],
        advisorNotes: [{ id: 'note-1', text: 'watch the greeting format' }],
        approval: { revision: 1, by: 'owner', at: '2026-12-13T00:00:00.000Z' },
      },
    })
    const stub = createRunnerStub({ behaviour: criteriaBehaviour(criteriaAnswer()) })
    const run = await runInProcess(
      s,
      ['run', 'criteria-draft', '--item', 'F-001', '--yes'],
      withRunner(s, stub),
    )
    expect(run.code, run.stderr).toBe(0)
    const runDir = readdirSync(join(s.workspace, '.atlas', 'proposals', 'criteria'))[0]
    const accepted = decideProposal(
      {
        cacheDir: join(s.workspace, '.atlas'),
        registryDir: join(s.workspace, 'registry'),
        eventLog: new EventLog(join(s.workspace, 'registry', 'events.jsonl')),
      },
      `${runDir}/P-001`,
      { action: 'accept' },
    )
    expect(accepted.criteriaDrafted).toEqual({ itemId: 'F-001', revision: 2 })
    const item = findPortItem(join(s.workspace, 'registry'), 'F-001')
    expect(item?.criteria?.revision).toBe(2)
    expect(item?.criteria?.entries.map((entry) => entry.id)).toEqual(['criterion-1'])
    expect(item?.criteria?.approval).toBeUndefined()
    expect(item?.criteria?.advisorNotes).toEqual([
      { id: 'note-1', text: 'watch the greeting format' },
    ])
    const gate = criteriaGate(item?.criteria)
    expect(gate.blockers.join(' ')).toContain('advisor note "note-1"')
    expect(gate.blockers.join(' ')).toContain('not approved by the owner')
  })

  it('refuses a criteria-draft acceptance that would invalidate a converted advisor note, writing nothing (ticket #203 review)', async () => {
    const s = seam()
    prepare(s)
    seedCriteriaItem(s, 'F-001', {
      criteria: {
        revision: 2,
        entries: [
          {
            id: 'old-check',
            tier: 'tier2',
            currentBehaviour: 'old behaviour',
            expectedBehaviour: 'old behaviour',
            evidence: ['src/app.py:1'],
          },
        ],
        advisorNotes: [
          {
            id: 'note-1',
            text: 'watch the greeting format',
            disposition: {
              kind: 'converted',
              criterionId: 'old-check',
              by: 'owner',
              at: '2026-12-13T00:00:00.000Z',
            },
          },
        ],
      },
    })
    const stub = createRunnerStub({ behaviour: criteriaBehaviour(criteriaAnswer()) })
    const run = await runInProcess(
      s,
      ['run', 'criteria-draft', '--item', 'F-001', '--yes'],
      withRunner(s, stub),
    )
    expect(run.code, run.stderr).toBe(0)
    const runDir = readdirSync(join(s.workspace, '.atlas', 'proposals', 'criteria'))[0] ?? ''
    const proposalPath = join(s.workspace, '.atlas', 'proposals', 'criteria', runDir, 'P-001.json')
    const itemPath = join(s.workspace, 'registry', 'items', 'F-001.json')
    const eventsPath = join(s.workspace, 'registry', 'events.jsonl')
    const itemBefore = readFileSync(itemPath, 'utf8')
    const proposalBefore = readFileSync(proposalPath, 'utf8')
    const eventsBefore = readFileSync(eventsPath, 'utf8')

    let refusal: unknown
    try {
      decideProposal(
        {
          cacheDir: join(s.workspace, '.atlas'),
          registryDir: join(s.workspace, 'registry'),
          eventLog: new EventLog(eventsPath),
        },
        `${runDir}/P-001`,
        { action: 'accept' },
      )
    } catch (error) {
      refusal = error
    }
    expect(refusal).toMatchObject({ code: 'ATLAS_CRITERIA_DRAFT_INCOMPATIBLE' })
    expect(readFileSync(itemPath, 'utf8')).toBe(itemBefore)
    expect(readFileSync(proposalPath, 'utf8')).toBe(proposalBefore)
    expect(readFileSync(eventsPath, 'utf8')).toBe(eventsBefore)
    expect(JSON.parse(readFileSync(proposalPath, 'utf8'))).toMatchObject({ decision: 'pending' })
  })

  it('refuses fabricated evidence at the CLI seam, fails twice and writes no proposal', async () => {
    const s = seam()
    prepare(s)
    seedCriteriaItem(s)
    const stub = createRunnerStub({
      behaviour: criteriaBehaviour(criteriaAnswer('agent-desk:File/src/fake.py')),
    })
    const result = await runInProcess(
      s,
      ['run', 'criteria-draft', '--item', 'F-001', '--yes'],
      withRunner(s, stub),
    )
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_RUN_PARTIAL')
    expect(result.stderr).toContain('criteria-draft answer refused')
    expect(result.stderr).toContain('1 issue')
    expect(result.stderr).not.toContain('agent-desk:File/src/fake.py')
    expect(stub.calls()).toHaveLength(2)
    expect(existsSync(join(s.workspace, '.atlas', 'proposals', 'criteria'))).toBe(false)
  })
})

function errorCode(result: { stderr: string }): string {
  return (JSON.parse(result.stderr) as { error: { code: string } }).error.code
}

/** Every complete JSON document in a stream, one per line or spread over lines. */
function jsonDocuments(text: string): unknown[] {
  const documents: unknown[] = []
  let buffer = ''
  for (const line of text.split('\n')) {
    buffer += `${line}\n`
    try {
      documents.push(JSON.parse(buffer))
      buffer = ''
    } catch {
      // Not complete yet: keep accumulating.
    }
  }
  return documents
}

/** The seam environment without any runner CLI: the real machine's ones are dropped too. */
function withoutRunners(s: Seam): NodeJS.ProcessEnv {
  return withoutPathEntries(s.env, (entry) =>
    RUNNER_ORDER.every((runner) => resolveExecutable(runner.executable, { path: entry }) === null),
  )
}

/** The environment without the PATH entries that hold one named executable. */
function withoutRunner(env: NodeJS.ProcessEnv, name: string): NodeJS.ProcessEnv {
  return withoutPathEntries(env, (entry) => resolveExecutable(name, { path: entry }) === null)
}

function withoutPathEntries(
  env: NodeJS.ProcessEnv,
  keep: (entry: string) => boolean,
): NodeJS.ProcessEnv {
  const dirs = (env.PATH ?? '').split(delimiter).filter(keep)
  return { ...env, PATH: dirs.join(delimiter) }
}
