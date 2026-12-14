import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { JobStore } from '../core/jobs/store.ts'
import { assignQueuedItem, enqueueItem } from '../core/queue/store.ts'
import { savePortItem } from '../core/registry/items.ts'
import { createSeam, git, parseJson, runInProcess, type Seam } from './seam.test-utils.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const seams: Seam[] = []

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

interface PromoteSetup {
  seam: Seam
  worktreePath: string
  portingRunId: string
  baseCommit: string
}

/** Passed machine proof as `atlas run prove` records it (#150). */
function passedProof() {
  return [
    {
      kind: 'unit' as const,
      name: 'hello-works hello greets by name',
      result: 'passed' as const,
      evidence: 'porting test run run-prove-1: exit 0 skipped:0 tests:executed(1)',
    },
  ]
}

/** A workspace whose item carries passed proof and a successful port outcome fixture. */
async function setupPromoteSeam(options: { proven?: boolean } = {}): Promise<PromoteSetup> {
  const seam = createSeam()
  seams.push(seam)
  const init = await runInProcess(seam, [
    'init',
    '--source',
    seam.source,
    '--target',
    seam.target,
    '--owner',
    'acme',
  ])
  expect(init.code, init.stderr).toBe(0)
  const registryDir = join(seam.workspace, 'registry')
  savePortItem(registryDir, {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Port hello',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/src/app.py'],
    links: [],
    tickets: [],
    criteria: {
      revision: 1,
      entries: [
        {
          id: 'hello-works',
          tier: 'tier2',
          currentBehaviour: 'hello greets by name',
          expectedBehaviour: 'hello greets by name',
          evidence: ['agent-desk:File/src/app.py'],
        },
      ],
      advisorNotes: [],
      approval: { revision: 1, by: 'owner', at: ISO },
    },
    proof: {
      behaviourChecks:
        options.proven === false
          ? [
              {
                kind: 'unit' as const,
                name: 'hello-works hello greets by name',
                result: 'failed' as const,
                evidence: 'porting test run run-prove-1: exit 2 FAILED: test exit 2',
              },
            ]
          : passedProof(),
      tiers: [],
      exceptions: [],
    },
  })
  enqueueItem({ registryDir, itemId: 'F-001' })
  assignQueuedItem({
    registryDir,
    itemId: 'F-001',
    agentId: 'agent-1',
    targetPath: seam.target,
    sourcePath: seam.source,
  })

  const cacheDir = join(seam.workspace, '.atlas')
  const portingRunId = 'run-20261213T000000Z-seam01'
  const worktreePath = join(cacheDir, 'port-worktrees', `F-001-${portingRunId}`)
  const baseCommit = git(seam.target, 'rev-parse', 'HEAD')
  git(seam.target, 'worktree', 'add', '-b', `port/F-001-${portingRunId}`, worktreePath, 'HEAD')
  writeFileSync(
    join(worktreePath, 'src', 'ported.ts'),
    "export function greet(name: string): string {\n  return 'hi ' + name\n}\n",
  )
  const runFolder = join(cacheDir, 'runs', portingRunId)
  mkdirSync(runFolder, { recursive: true })
  writeFileSync(
    join(runFolder, 'outcome.json'),
    `${JSON.stringify(
      {
        runId: portingRunId,
        itemId: 'F-001',
        agentId: 'agent-1',
        runnerName: 'claude',
        model: null,
        outcome: 'succeeded',
        worktreePath,
        branch: `port/F-001-${portingRunId}`,
        baseCommit,
        sourceCommit: null,
        agentCommitted: false,
        changedFiles: ['src/ported.ts'],
        diffStat: '',
        targetDirty: false,
        targetStatus: [],
        sourceFiles: [],
        transcriptPath: join(runFolder, 'transcript.jsonl'),
        runFolder,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return { seam, worktreePath, portingRunId, baseCommit }
}

function promoteJobs(seam: Seam) {
  const jobs = new JobStore(join(seam.workspace, '.atlas', 'graph.db'))
  try {
    return jobs.list().filter((job) => job.type === 'promote')
  } finally {
    jobs.close()
  }
}

/** Reassign the item right after promotion's commit, before its release check (issue #186). */
function reassignDuringCommit(seam: Seam): void {
  const queuePath = join(seam.workspace, 'registry', 'queue.json').replace(/\\/g, '/')
  const scriptPath = join(seam.root, 'reassign-during-commit.cjs').replace(/\\/g, '/')
  writeFileSync(
    scriptPath,
    [
      "const fs = require('node:fs')",
      `const queuePath = ${JSON.stringify(queuePath)}`,
      "const record = JSON.parse(fs.readFileSync(queuePath, 'utf8'))",
      'for (const entry of record.entries) {',
      "  if (entry.itemId === 'F-001' && entry.assignment) entry.assignment.agentId = 'agent-2'",
      '}',
      "fs.writeFileSync(queuePath, JSON.stringify(record, null, 2) + '\\n')",
      '',
    ].join('\n'),
  )
  const commonDir = resolve(seam.target, git(seam.target, 'rev-parse', '--git-common-dir'))
  const hooksDir = join(commonDir, 'hooks')
  mkdirSync(hooksDir, { recursive: true })
  const hookPath = join(hooksDir, 'post-commit')
  const nodePath = process.execPath.replace(/\\/g, '/')
  writeFileSync(hookPath, `#!/bin/sh\n"${nodePath}" "${scriptPath}"\n`)
  chmodSync(hookPath, 0o755)
}

describe('atlas run promote (seam)', () => {
  it('promotes a proven item: target HEAD fast-forwards to the promotion commit', async () => {
    const { seam, worktreePath, baseCommit } = await setupPromoteSeam()
    const sourceHeadBefore = git(seam.source, 'rev-parse', 'HEAD')
    const result = await runInProcess(seam, ['run', 'promote', '--item', 'F-001', '--json'])
    expect(result.code, result.stderr).toBe(0)
    const parsed = parseJson<{
      dryRun: boolean
      commit: string
      targetHeadBefore: string
      targetHeadAfter: string
      branch: string
      changedFiles: string[]
      queueReleased: boolean
      skippedQueueRelease?: boolean
    }>(result)
    expect(parsed.dryRun).toBe(false)
    expect(parsed.targetHeadBefore).toBe(baseCommit)
    expect(parsed.targetHeadAfter).toBe(parsed.commit)
    expect(parsed.changedFiles).toContain('src/ported.ts')
    expect(parsed.queueReleased).toBe(true)
    expect(parsed.skippedQueueRelease).toBeUndefined()
    // The target HEAD advanced (this is what atlas build will pin next).
    expect(git(seam.target, 'rev-parse', 'HEAD')).toBe(parsed.commit)
    expect(git(worktreePath, 'status', '--porcelain', '--untracked-files=all')).toBe('')
    expect(git(seam.source, 'rev-parse', 'HEAD')).toBe(sourceHeadBefore)
    expect(promoteJobs(seam)).toHaveLength(1)
    const events = readFileSync(join(seam.workspace, 'registry', 'events.jsonl'), 'utf8')
    expect(events).toContain('porting.promoted')
  })

  it('dry-run prints the promotion plan and writes nothing', async () => {
    const { seam, worktreePath, baseCommit } = await setupPromoteSeam()
    const eventsBefore = readFileSync(join(seam.workspace, 'registry', 'events.jsonl'), 'utf8')
    const result = await runInProcess(seam, ['run', 'promote', '--item', 'F-001', '--dry-run'])
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('dry-run F-001')
    expect(result.stdout).toContain('src/ported.ts')
    expect(git(seam.target, 'rev-parse', 'HEAD')).toBe(baseCommit)
    expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(baseCommit)
    expect(readFileSync(join(seam.workspace, 'registry', 'events.jsonl'), 'utf8')).toBe(
      eventsBefore,
    )
    expect(promoteJobs(seam)).toHaveLength(0)
  })

  it('refuses an unproven item with exit 1 and the coded anatomy, target untouched', async () => {
    const { seam, baseCommit } = await setupPromoteSeam({ proven: false })
    const result = await runInProcess(seam, ['run', 'promote', '--item', 'F-001'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_PORTING_NOT_PROVEN')
    expect(git(seam.target, 'rev-parse', 'HEAD')).toBe(baseCommit)
    expect(promoteJobs(seam)).toHaveLength(0)
  })

  it('usage: promote needs --item', async () => {
    const { seam } = await setupPromoteSeam()
    const result = await runInProcess(seam, ['run', 'promote'])
    expect(result.code).toBe(2)
  })

  it('prints the promotion result text without the release-skipped note when released (issue #186)', async () => {
    const { seam } = await setupPromoteSeam()
    const result = await runInProcess(seam, ['run', 'promote', '--item', 'F-001'])
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('promote     F-001')
    expect(result.stdout).toContain('changed     1 file(s)')
    expect(result.stdout).not.toContain('release skipped')
  })

  it('prints and serializes skippedQueueRelease when the holder is reassigned during promotion (issue #186)', async () => {
    const textSetup = await setupPromoteSeam()
    reassignDuringCommit(textSetup.seam)
    const textResult = await runInProcess(textSetup.seam, ['run', 'promote', '--item', 'F-001'])
    expect(textResult.code, textResult.stderr).toBe(0)
    expect(textResult.stdout).toContain('release skipped')

    const jsonSetup = await setupPromoteSeam()
    reassignDuringCommit(jsonSetup.seam)
    const jsonResult = await runInProcess(jsonSetup.seam, [
      'run',
      'promote',
      '--item',
      'F-001',
      '--json',
    ])
    expect(jsonResult.code, jsonResult.stderr).toBe(0)
    const parsed = parseJson<{
      queueReleased: boolean
      skippedQueueRelease?: boolean
    }>(jsonResult)
    expect(parsed.queueReleased).toBe(false)
    expect(parsed.skippedQueueRelease).toBe(true)
  })
})
