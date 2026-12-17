import { createHmac } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PortItem, ProofRecord } from '../../shared/contracts.ts'
import { asJson, canonicalJson } from '../../shared/json.ts'
import { legacyProofQualification } from '../../testing/acceptance-fixture.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import { addIdentity, ensureIdentityStore } from '../identity/store.ts'
import { proofDigest } from '../proof/digest.ts'
import { editItemFields, setItemWho } from '../registry/item-writes.ts'
import { findPortItem, savePortItem } from '../registry/items.ts'
import { deriveBoardState } from './derive.ts'
import {
  migrateLegacyProofQualification,
  PROOF_QUALIFICATION_KEY_FILE,
  proofQualificationBlockers,
  proofQualificationFilePath,
  qualificationKeyFilePath,
  qualifyProductProofWrite,
} from './qualification.ts'
import { registryProofAssessment, registryProofBlockers } from './registry-blockers.ts'
import { confirmItemDone } from './store.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const dirs: string[] = []

function tempRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-qualification-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'items'), { recursive: true })
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function criteria() {
  return {
    revision: 1,
    entries: [
      {
        id: 'zoom-follows-pointer',
        tier: 'tier2' as const,
        currentBehaviour: 'Zoom centres on the canvas centre',
        expectedBehaviour: 'Zoom centres on the pointer',
        evidence: ['agent-desk:File/zoom.py'],
      },
    ],
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function historicalProof(overrides: Partial<ProofRecord> = {}): ProofRecord {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260 test output' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
    ownerConfirmation: { by: 'owner', at: ISO },
    ...overrides,
  }
}

function item(id: string, proof: ProofRecord): PortItem {
  return {
    schemaVersion: 1,
    id,
    title: `Item ${id}`,
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
    criteria: criteria(),
    proof,
  }
}

function productItem(registryDir: string, id: string): void {
  const raw = historicalProof()
  const sealed = qualifyProductProofWrite({
    registryDir,
    itemId: id,
    proof: raw,
    actor: 'agent-a',
  })
  savePortItem(registryDir, item(id, sealed))
}

describe('proof qualification trust boundary', () => {
  it('does not qualify a hand-written legacy proof through ordinary item edits or saves', () => {
    const registry = tempRegistry()
    productItem(registry, 'F-000')
    const handWritten = historicalProof({ qualification: legacyProofQualification() })
    savePortItem(registry, item('F-001', handWritten))
    expect(proofQualificationBlockers(registry, 'F-001', handWritten).length).toBeGreaterThan(0)
    editItemFields({ registryDir: registry, itemId: 'F-001', title: 'Renamed', by: 'owner' })
    setItemWho({ registryDir: registry, itemId: 'F-001', who: 'agent', by: 'owner' })
    const after = findPortItem(registry, 'F-001') as PortItem
    expect(after.proof?.qualification).toEqual(legacyProofQualification())
    expect(registryProofBlockers(registry, after).join(' ')).toContain('qualification')
    expect(
      deriveBoardState(after, undefined, [], registryProofBlockers(registry, after), {
        trustedLegacyQualification: false,
      }).column,
    ).toBe('blocked')
    const journal = JSON.parse(readFileSync(proofQualificationFilePath(registry), 'utf8')) as {
      entries: Array<{ itemId: string }>
    }
    expect(journal.entries.map((entry) => entry.itemId)).not.toContain('F-001')
  })

  it('rejects a hand-forged journal entry that was not written through an authorized proof write', () => {
    const registry = tempRegistry()
    productItem(registry, 'F-000')
    const proof = historicalProof({
      qualification: {
        schemaVersion: 3,
        writtenBy: 'migration',
        policy: 'legacy-trusted-migration',
        entryId: 'PQ-forged-entry',
      },
    })
    savePortItem(registry, item('F-001', proof))
    const journalPath = proofQualificationFilePath(registry)
    const existing = JSON.parse(readFileSync(journalPath, 'utf8')) as {
      schemaVersion: number
      entries: unknown[]
    }
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        schemaVersion: 2,
        entries: [
          ...existing.entries,
          {
            entryId: 'PQ-forged-entry',
            itemId: 'F-001',
            proofDigest: proofDigest(proof),
            policy: 'legacy-trusted-migration',
            writtenBy: 'migration',
            recordedAt: ISO,
            actor: 'owner',
            signature: 'f'.repeat(64),
          },
        ],
      })}\n`,
    )
    const blockers = proofQualificationBlockers(registry, 'F-001', proof)
    expect(blockers.join(' ')).toContain('could not be verified')
  })

  it('requires owner authority for explicit migration and audits the authenticated entry', () => {
    const registry = tempRegistry()
    const ensured = ensureIdentityStore(registry, { now: () => new Date(ISO) })
    if (ensured.ownerCredential === undefined) {
      throw new Error('test expected a fresh owner credential')
    }
    addIdentity({
      registryDir: registry,
      credential: ensured.ownerCredential,
      id: 'agent-a',
      kind: 'agent',
    })
    const handWritten = historicalProof({ qualification: legacyProofQualification() })
    savePortItem(registry, item('F-001', handWritten))
    expect(proofQualificationBlockers(registry, 'F-001', handWritten).length).toBeGreaterThan(0)
    expect(existsSync(join(registry, PROOF_QUALIFICATION_KEY_FILE))).toBe(false)
    try {
      migrateLegacyProofQualification({
        registryDir: registry,
        itemId: 'F-001',
        identity: 'agent-a',
        by: 'agent-a',
      })
      throw new Error('expected non-owner migration to be refused')
    } catch (error) {
      expect(error).toBeInstanceOf(AtlasError)
      expect((error as AtlasError).code).toBe(ATLAS_CODES.identityDenied)
    }
    expect(existsSync(join(registry, PROOF_QUALIFICATION_KEY_FILE))).toBe(false)
    expect(proofQualificationBlockers(registry, 'F-001', handWritten).length).toBeGreaterThan(0)

    const migrated = migrateLegacyProofQualification({
      registryDir: registry,
      itemId: 'F-001',
      identity: 'owner',
      by: 'owner',
      now: () => new Date(ISO),
    })
    expect(migrated.proof?.qualification).toMatchObject({
      schemaVersion: 3,
      writtenBy: 'migration',
      policy: 'legacy-trusted-migration',
    })
    expect(migrated.proof?.qualification?.entryId).toMatch(/^PQ-/)
    expect(proofQualificationBlockers(registry, 'F-001', migrated.proof as ProofRecord)).toEqual([])
    const assessment = registryProofAssessment(registry, migrated)
    expect(assessment.blockers).toEqual([])
    expect(assessment.trustedLegacyQualification).toBe(true)
    expect(
      deriveBoardState(migrated, undefined, [], assessment.blockers, {
        trustedLegacyQualification: assessment.trustedLegacyQualification,
      }).column,
    ).toBe('done')
    const events = new EventLog(join(registry, 'events.jsonl')).read()
    expect(events.some((event) => event.kind === 'proof.qualificationMigrated')).toBe(true)
    const audit = events.find((event) => event.kind === 'proof.qualificationMigrated')
    expect(audit).toMatchObject({
      subjectId: 'F-001',
      actor: 'owner',
      identityId: 'owner',
      identityKind: 'owner',
    })
    // A later hand edit to the proof breaks the authenticated digest binding.
    const tampered = {
      ...(migrated.proof as ProofRecord),
      leanness: { ...migrated.proof?.leanness, productionLoc: 99 },
    } as ProofRecord
    savePortItem(registry, { ...migrated, proof: tampered })
    expect(proofQualificationBlockers(registry, 'F-001', tampered).join(' ')).toContain(
      'not bound to a product-written qualification record',
    )
    // A hand edit to the journal signature is also detected.
    const journal = JSON.parse(readFileSync(proofQualificationFilePath(registry), 'utf8')) as {
      schemaVersion: number
      entries: Array<{ signature: string }>
    }
    const entries = journal.entries.map((entry) => ({ ...entry, signature: '0'.repeat(64) }))
    writeFileSync(
      proofQualificationFilePath(registry),
      `${JSON.stringify({ schemaVersion: 2, entries })}\n`,
    )
    expect(
      proofQualificationBlockers(registry, 'F-001', migrated.proof as ProofRecord).join(' '),
    ).toContain('could not be verified')
  })

  it('keeps the signing key outside the workspace and refuses workspace-file-only forgery', () => {
    const registry = tempRegistry()
    productItem(registry, 'F-000')
    const keyPath = qualificationKeyFilePath(registry)
    expect(existsSync(keyPath)).toBe(true)
    expect(existsSync(join(registry, PROOF_QUALIFICATION_KEY_FILE))).toBe(false)
    expect(relative(resolve(registry), resolve(keyPath)).startsWith('..')).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(keyPath).mode & 0o077).toBe(0)
    }
    const key = readFileSync(keyPath, 'utf8').trim()
    const workspaceFiles: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile()) workspaceFiles.push(full)
      }
    }
    walk(registry)
    for (const file of workspaceFiles) {
      expect(readFileSync(file, 'utf8'), file).not.toContain(key)
    }

    const forgedProof = historicalProof({
      ownerConfirmation: undefined,
      qualification: {
        schemaVersion: 3,
        writtenBy: 'migration',
        policy: 'legacy-trusted-migration',
        entryId: 'PQ-forged-by-hand',
      },
    })
    savePortItem(registry, item('F-999', forgedProof))
    const guessedKey = 'Z'.repeat(43)
    const payload = {
      entryId: 'PQ-forged-by-hand',
      itemId: 'F-999',
      proofDigest: proofDigest(forgedProof),
      policy: 'legacy-trusted-migration' as const,
      writtenBy: 'migration' as const,
      recordedAt: ISO,
      actor: 'owner',
    }
    const signature = createHmac('sha256', guessedKey)
      .update(canonicalJson(asJson(payload)), 'utf8')
      .digest('hex')
    const journalPath = proofQualificationFilePath(registry)
    const existing = JSON.parse(readFileSync(journalPath, 'utf8')) as {
      schemaVersion: number
      entries: unknown[]
    }
    writeFileSync(
      journalPath,
      `${JSON.stringify({
        schemaVersion: 2,
        entries: [...existing.entries, { ...payload, signature }],
      })}\n`,
    )
    expect(proofQualificationBlockers(registry, 'F-999', forgedProof).join(' ')).toContain(
      'could not be verified',
    )
    const assessment = registryProofAssessment(registry, item('F-999', forgedProof))
    expect(assessment.trustedLegacyQualification).toBe(false)
    expect(() => confirmItemDone({ registryDir: registry, itemId: 'F-999', by: 'owner' })).toThrow(
      /qualification/,
    )
  })

  it('refuses a legacy workspace-held key clearly instead of trusting it', () => {
    const registry = tempRegistry()
    writeFileSync(join(registry, PROOF_QUALIFICATION_KEY_FILE), 'L'.repeat(43))
    expect(() =>
      qualifyProductProofWrite({
        registryDir: registry,
        itemId: 'F-001',
        proof: historicalProof(),
        actor: 'agent-a',
      }),
    ).toThrow(/legacy workspace-held proof qualification key/)
    const handWritten = historicalProof({ qualification: legacyProofQualification() })
    expect(proofQualificationBlockers(registry, 'F-001', handWritten).join(' ')).toContain(
      'legacy workspace-held proof qualification key',
    )
  })

  it('rolls back item, journal and event state when migration audit appending fails', () => {
    const registry = tempRegistry()
    const raw = historicalProof()
    savePortItem(registry, item('F-001', raw))
    const itemBefore = readFileSync(join(registry, 'items', 'F-001.json'))
    const eventPath = join(registry, 'events.jsonl')
    const failingLog = {
      path: eventPath,
      append() {
        throw new Error('injected migration audit failure')
      },
    } as never
    expect(() =>
      migrateLegacyProofQualification({
        registryDir: registry,
        itemId: 'F-001',
        identity: 'owner',
        by: 'owner',
        eventLog: failingLog,
      }),
    ).toThrow(/injected migration audit failure/)
    expect(readFileSync(join(registry, 'items', 'F-001.json'))).toEqual(itemBefore)
    expect(existsSync(proofQualificationFilePath(registry))).toBe(false)
    expect(existsSync(eventPath)).toBe(false)
    expect(
      proofQualificationBlockers(
        registry,
        'F-001',
        findPortItem(registry, 'F-001')?.proof as ProofRecord,
      ).length,
    ).toBeGreaterThan(0)
  })

  it('never seals a validation-only proof or appends a production qualification entry', () => {
    const registry = tempRegistry()
    const validationProof = historicalProof({ validationOnly: true })
    expect(() =>
      qualifyProductProofWrite({
        registryDir: registry,
        itemId: 'F-001',
        proof: validationProof,
        actor: 'validator',
      }),
    ).toThrow(/validation-only proof cannot receive/)
    expect(existsSync(proofQualificationFilePath(registry))).toBe(false)
  })
})
