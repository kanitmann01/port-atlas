import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { proofDigest } from '../core/proof/digest.ts'
import { findPortItem, savePortItem } from '../core/registry/items.ts'
import { REGISTRY_DIR } from '../core/workspace/config.ts'
import type { PortItem, ProofRecord } from '../shared/contracts.ts'
import { verifiedProofFixture } from '../testing/acceptance-fixture.ts'
import { createSeam, parseJson, runAsProcess, runInProcess, type Seam } from './seam.test-utils.ts'

const seams: Seam[] = []
const ISO = '2026-12-13T09:30:00.000Z'

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

function criteria(ids: readonly string[]) {
  return {
    revision: 1,
    entries: ids.map((id) => ({
      id,
      tier: 'tier2' as const,
      currentBehaviour: `old ${id}`,
      expectedBehaviour: `new ${id}`,
      evidence: ['agent-desk:File/ask.py'],
    })),
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function baseItem(id: string, ids: readonly string[]): PortItem {
  return {
    schemaVersion: 1,
    id,
    title: `Item ${id}`,
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:Route/api/ask'],
    links: [],
    tickets: [],
    criteria: criteria(ids),
  }
}

function fullMapping() {
  return [
    {
      criterionId: 'C-1',
      coveredBy: [
        { criterionId: 'A-1', checkNames: ['absorb check'], evidence: ['pr-absorb output'] },
      ],
    },
    {
      criterionId: 'C-2',
      coveredBy: [
        { criterionId: 'A-2', checkNames: ['absorb check'], evidence: ['pr-absorb output'] },
      ],
    },
  ]
}

let ownerCredential = ''

async function init(s: Seam): Promise<void> {
  const result = await runInProcess(s, [
    'init',
    '--source',
    s.source,
    '--target',
    s.target,
    '--owner',
    'acme',
    '--json',
  ])
  expect(result.code, result.stderr).toBe(0)
  ownerCredential = parseJson<{ ownerCredential?: string }>(result).ownerCredential ?? ''
  expect(ownerCredential).toBeTruthy()
}

function withCredential(s: Seam): NodeJS.ProcessEnv {
  return { ...s.env, ATLAS_IDENTITY_CREDENTIAL: ownerCredential }
}

function seedAbsorption(s: Seam): { targetRevision: Record<string, string>; proofDigest: string } {
  const registryDir = join(s.workspace, REGISTRY_DIR)
  mkdirSync(join(registryDir, 'items'), { recursive: true })
  savePortItem(registryDir, baseItem('F-015', ['C-1', 'C-2']))
  const absorbingBase = baseItem('F-017', ['A-1', 'A-2'])
  const baseProof: ProofRecord = {
    behaviourChecks: [
      { kind: 'unit', name: 'absorb check', result: 'passed', evidence: 'pr-absorb output' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
  }
  const proof = verifiedProofFixture(registryDir, absorbingBase, baseProof, {
    criteriaRevision: 1,
    criteria: ['A-1', 'A-2'],
  })
  savePortItem(registryDir, { ...absorbingBase, proof })
  const implementation = proof.authoritativeValidation?.implementationRevision
  if (implementation === undefined) throw new Error('fixture proof has no implementation binding')
  return {
    targetRevision: {
      portingRunId: implementation.portingRunId,
      branch: implementation.branch,
      baseCommit: implementation.baseCommit,
      headCommit: implementation.headCommit,
      treeHash: implementation.treeHash,
    },
    proofDigest: proofDigest(proof),
  }
}

function readItem(s: Seam, id: string): PortItem {
  return JSON.parse(
    readFileSync(join(s.workspace, REGISTRY_DIR, 'items', `${id}.json`), 'utf8'),
  ) as PortItem
}

function events(s: Seam): string {
  try {
    return readFileSync(join(s.workspace, REGISTRY_DIR, 'events.jsonl'), 'utf8')
  } catch {
    return ''
  }
}

function writeMapping(s: Seam, name: string, mapping: unknown): string {
  const path = join(s.workspace, name)
  writeFileSync(path, JSON.stringify(mapping))
  return name
}

describe('the absorption provenance CLI seam (ticket #201)', { timeout: 60_000 }, () => {
  it('records partial coverage, blocks disposal, refreshes to full coverage, disposes and shows status', async () => {
    const s = seam()
    await init(s)
    const binding = seedAbsorption(s)
    const partialFile = writeMapping(s, 'partial.json', {
      targetRevision: binding.targetRevision,
      proofDigest: binding.proofDigest,
      criteria: [fullMapping()[0]],
    })

    const partial = runAsProcess(
      s,
      [
        'item',
        'absorb',
        'F-015',
        '--absorbing',
        'F-017',
        '--file',
        partialFile,
        '--decision',
        'shared:Decision/adr-a',
        '--by',
        'owner',
      ],
      withCredential(s),
    )
    expect(partial.code, partial.stderr).toBe(0)
    expect(partial.stdout).toContain('1 criterion/criteria covered, 1 unresolved')
    const afterPartial = readItem(s, 'F-015')
    expect(afterPartial.absorbedBy?.itemId).toBe('F-017')
    expect(afterPartial.absorbedBy?.criteria).toHaveLength(1)
    expect(events(s)).toContain('absorption.recorded')

    const refusedDispose = await runInProcess(
      s,
      ['item', 'dispose-absorbed', 'F-015', '--decision', 'shared:Decision/adr-d', '--by', 'owner'],
      withCredential(s),
    )
    expect(refusedDispose.code).toBe(1)
    expect(refusedDispose.stderr).toContain('ATLAS_ABSORPTION_INCOMPLETE')
    expect(readItem(s, 'F-015').absorbedBy?.disposition).toBeUndefined()
    expect(events(s)).not.toContain('absorption.disposed')

    const fullFile = writeMapping(s, 'full.json', {
      targetRevision: binding.targetRevision,
      proofDigest: binding.proofDigest,
      criteria: fullMapping(),
    })
    const refreshed = runAsProcess(
      s,
      [
        'item',
        'absorb',
        'F-015',
        '--absorbing',
        'F-017',
        '--file',
        fullFile,
        '--decision',
        'shared:Decision/adr-a',
        '--replace',
        '--by',
        'owner',
      ],
      withCredential(s),
    )
    expect(refreshed.code, refreshed.stderr).toBe(0)
    expect(refreshed.stdout).toContain('2 criterion/criteria covered, 0 unresolved')
    const statusBefore = await runInProcess(s, ['status', '--item', 'F-015', '--json'])
    expect(statusBefore.code, statusBefore.stderr).toBe(0)
    const factsBefore = parseJson<{
      item: {
        status: string
        absorption: {
          complete: boolean
          disposed: boolean
          blockers: string[]
          criteria: Array<{ criterionId: string; status: string }>
        }
      }
    }>(statusBefore).item
    expect(factsBefore.status).not.toBe('skipped')
    expect(factsBefore.absorption.complete).toBe(true)
    expect(factsBefore.absorption.disposed).toBe(false)
    expect(factsBefore.absorption.blockers.join(' ')).toContain(
      'owner disposal decision reference is missing',
    )

    const disposed = runAsProcess(
      s,
      ['item', 'dispose-absorbed', 'F-015', '--decision', 'shared:Decision/adr-d', '--by', 'owner'],
      withCredential(s),
    )
    expect(disposed.code, disposed.stderr).toBe(0)
    expect(disposed.stdout).toContain('shared:Decision/adr-d')
    expect(readItem(s, 'F-015').absorbedBy?.disposition?.decisionRef).toBe('shared:Decision/adr-d')
    expect(events(s)).toContain('absorption.disposed')

    const status = await runInProcess(s, ['status', '--item', 'F-015'])
    expect(status.code, status.stderr).toBe(0)
    expect(status.stdout).toContain('lifecycle  skipped')
    expect(status.stdout).toContain('Absorbed by F-017')
    expect(status.stdout).toContain('absorbed   by F-017')
    const statusJson = await runInProcess(s, ['status', '--item', 'F-015', '--json'])
    const facts = parseJson<{
      item: {
        status: string
        absorption: { disposed: boolean; disposition: { decisionRef: string } | null }
      }
    }>(statusJson).item
    expect(facts.status).toBe('skipped')
    expect(facts.absorption.disposed).toBe(true)
    expect(facts.absorption.disposition?.decisionRef).toBe('shared:Decision/adr-d')
  })

  it('refuses self absorption, duplicate assignment and non-owner identities coded, writing nothing', async () => {
    const s = seam()
    await init(s)
    const binding = seedAbsorption(s)
    const mapping = {
      targetRevision: binding.targetRevision,
      proofDigest: binding.proofDigest,
      criteria: fullMapping(),
    }
    const file = writeMapping(s, 'mapping.json', mapping)
    const before = readFileSync(join(s.workspace, REGISTRY_DIR, 'items', 'F-015.json'), 'utf8')

    const self = await runInProcess(
      s,
      [
        'item',
        'absorb',
        'F-015',
        '--absorbing',
        'F-015',
        '--file',
        file,
        '--decision',
        'shared:Decision/adr-a',
        '--by',
        'owner',
      ],
      withCredential(s),
    )
    expect(self.code).toBe(1)
    expect(self.stderr).toContain('ATLAS_ABSORPTION_SELF')

    const added = await runInProcess(
      s,
      [
        'identity',
        'add',
        '--id',
        'agent-1',
        '--kind',
        'agent',
        '--identity-credential',
        ownerCredential,
        '--json',
      ],
      s.env,
    )
    expect(added.code, added.stderr).toBe(0)
    const agentCredential = parseJson<{ credential?: string }>(added).credential ?? ''
    expect(agentCredential).toBeTruthy()
    const denied = await runInProcess(
      s,
      [
        'item',
        'absorb',
        'F-015',
        '--absorbing',
        'F-017',
        '--file',
        file,
        '--decision',
        'shared:Decision/adr-a',
        '--by',
        'agent-1',
        '--identity',
        'agent-1',
        '--identity-credential',
        agentCredential,
      ],
      s.env,
    )
    expect(denied.code).toBe(1)
    expect(denied.stderr).toContain('ATLAS_IDENTITY_DENIED')
    expect(readFileSync(join(s.workspace, REGISTRY_DIR, 'items', 'F-015.json'), 'utf8')).toBe(
      before,
    )

    const recorded = await runInProcess(
      s,
      [
        'item',
        'absorb',
        'F-015',
        '--absorbing',
        'F-017',
        '--file',
        file,
        '--decision',
        'shared:Decision/adr-a',
        '--by',
        'owner',
      ],
      withCredential(s),
    )
    expect(recorded.code, recorded.stderr).toBe(0)
    const duplicate = await runInProcess(
      s,
      [
        'item',
        'absorb',
        'F-015',
        '--absorbing',
        'F-017',
        '--file',
        file,
        '--decision',
        'shared:Decision/adr-a',
        '--by',
        'owner',
      ],
      withCredential(s),
    )
    expect(duplicate.code).toBe(1)
    expect(duplicate.stderr).toContain('ATLAS_ABSORPTION_DUPLICATE')
    expect(
      findPortItem(join(s.workspace, REGISTRY_DIR), 'F-015')?.absorbedBy?.criteria,
    ).toHaveLength(2)
  })
})
