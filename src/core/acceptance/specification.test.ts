import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { addIdentity, ensureIdentityStore } from '../identity/store.ts'
import { savePortItem } from '../registry/items.ts'
import { type Workspace, workspaceFrom } from '../workspace/config.ts'
import {
  approveBehaviourSpec,
  freezeBehaviourSpec,
  loadBehaviourSpec,
  loadFrozenSpec,
  resolveSpecEscalation,
  saveBehaviourSpecDraft,
  sha256Hex,
  verifyPinnedSourceEvidence,
} from './specification.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  }
})

interface Setup {
  root: string
  workspace: Workspace
  registryDir: string
  commit: string
  sourcePath: string
  sourceHash: string
  ownerCredential: string
  verifierCredential: string
  agentCredential: string
}

function setup(): Setup {
  const root = mkdtempSync(join(tmpdir(), 'atlas-spec-'))
  dirs.push(root)
  const registryDir = join(root, 'registry')
  mkdirSync(join(registryDir, 'items'), { recursive: true })
  mkdirSync(join(root, '.atlas'), { recursive: true })
  mkdirSync(join(root, 'agent-desk'), { recursive: true })
  mkdirSync(join(root, 'nexuus-bot'), { recursive: true })
  const workspace = workspaceFrom(root, {
    schemaVersion: 1,
    repositories: [
      {
        name: 'agent-desk',
        path: 'agent-desk',
        role: 'source',
        github: { owner: 'acme', name: 'agent-desk' },
      },
      {
        name: 'nexuus-bot',
        path: 'nexuus-bot',
        role: 'target',
        github: { owner: 'acme', name: 'nexuus-bot' },
      },
    ],
    adapters: { substrate: 'graphify' },
    runner: 'hermes',
  })
  const owner = ensureIdentityStore(registryDir)
  const ownerCredential = owner.ownerCredential
  if (ownerCredential === undefined) throw new Error('owner credential expected')
  const verifierCredential = addIdentity({
    registryDir,
    credential: ownerCredential,
    id: 'verifier-1',
    kind: 'verifier',
  }).credential
  const agentCredential = addIdentity({
    registryDir,
    credential: ownerCredential,
    id: 'agent-1',
    kind: 'agent',
  }).credential
  const commit = 'abc1234'
  const exportDir = join(root, '.atlas', 'repos', 'agent-desk', commit)
  mkdirSync(join(exportDir, 'src'), { recursive: true })
  const sourcePath = join(exportDir, 'src', 'app.py')
  writeFileSync(sourcePath, 'def greet(name):\n    return name\n')
  const sourceHash = sha256Hex(readFileSync(sourcePath))
  savePortItem(registryDir, {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Greeting',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/src/app.py'],
    links: [],
    tickets: [],
    criteria: {
      revision: 2,
      entries: [
        {
          id: 'greets-name',
          tier: 'tier2',
          currentBehaviour: 'greet returns the name',
          expectedBehaviour: 'greet returns the name',
          evidence: ['agent-desk:File/src/app.py'],
        },
        {
          id: 'handles-empty',
          tier: 'tier3',
          currentBehaviour: 'empty name is preserved',
          expectedBehaviour: 'empty name is preserved',
          evidence: ['agent-desk:File/src/app.py'],
        },
      ],
      advisorNotes: [],
      approval: { revision: 2, by: 'owner', at: ISO },
    },
  })
  return {
    root,
    workspace,
    registryDir,
    commit,
    sourcePath,
    sourceHash,
    ownerCredential,
    verifierCredential,
    agentCredential,
  }
}

function draft(env: Setup, overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    itemId: 'F-001',
    revision: 1,
    criteriaRevision: 2,
    summary: 'greet behaves as observed in the pinned source',
    sourceEvidence: [
      {
        pointer: 'agent-desk:File/src/app.py',
        path: 'src/app.py',
        sha256: env.sourceHash,
        commit: env.commit,
      },
    ],
    expectedBehaviours: [
      {
        criterionId: 'greets-name',
        behaviour: 'greet returns the input name',
        derivation: 'source-derived',
        sourceEvidence: ['agent-desk:File/src/app.py'],
      },
      {
        criterionId: 'handles-empty',
        behaviour: 'greet preserves an empty name',
        derivation: 'source-derived',
        sourceEvidence: ['agent-desk:File/src/app.py'],
      },
    ],
    referenceFixtures: [
      {
        id: 'greet-fixture',
        criterionIds: ['greets-name'],
        output: 'ada\n',
        provenance: 'inferred-from-specification',
        deterministic: true,
      },
      {
        id: 'empty-fixture',
        criterionIds: ['handles-empty'],
        output: '\n',
        provenance: 'observed-from-source',
        deterministic: true,
        sourceEvidence: 'agent-desk:File/src/app.py',
      },
    ],
    materialDecisions: [
      {
        id: 'trim-trailing-newline',
        description: 'a single trailing newline is not observable output',
        rationale: 'the reference fixture prints lines with a terminal newline',
      },
    ],
    escalations: [],
    ...overrides,
  }
}

function refusal(fn: () => unknown): AtlasError {
  try {
    fn()
  } catch (error) {
    if (error instanceof AtlasError) return error
    throw error
  }
  throw new Error('expected an AtlasError refusal')
}

describe('behavioural specification authorship, approval and freeze', () => {
  it('requires a verifier identity for drafts and refuses owner approval fields in drafts', () => {
    const env = setup()
    const agent = refusal(() =>
      saveBehaviourSpecDraft({
        registryDir: env.registryDir,
        spec: draft(env),
        identity: 'agent-1',
      }),
    )
    expect(agent.code).toBe(ATLAS_CODES.verifierRequired)
    const owner = refusal(() =>
      saveBehaviourSpecDraft({ registryDir: env.registryDir, spec: draft(env), identity: 'owner' }),
    )
    expect(owner.code).toBe(ATLAS_CODES.verifierRequired)
    const forged = refusal(() =>
      saveBehaviourSpecDraft({
        registryDir: env.registryDir,
        spec: draft(env, {
          approval: { revision: 1, by: 'owner', at: ISO, evidenceRevision: 'x' },
        }),
        identity: 'verifier-1',
      }),
    )
    expect(forged.code).toBe(ATLAS_CODES.verificationSpecInvalid)
    expect(loadBehaviourSpec(env.registryDir, 'F-001', 1)).toBeNull()
  })

  it('saves append-only revisions bound to current criteria and rejects stale or unknown criteria', () => {
    const env = setup()
    const saved = saveBehaviourSpecDraft({
      registryDir: env.registryDir,
      spec: draft(env),
      identity: 'verifier-1',
      now: () => new Date(ISO),
    })
    expect(saved.revision).toBe(1)
    expect(saved.referenceFixtures[0]?.provenance).toBe('inferred-from-specification')
    const stale = refusal(() =>
      saveBehaviourSpecDraft({
        registryDir: env.registryDir,
        spec: draft(env, { revision: 2, criteriaRevision: 1 }),
        identity: 'verifier-1',
      }),
    )
    expect(stale.code).toBe(ATLAS_CODES.verificationSpecStale)
    const unknownCriterion = refusal(() =>
      saveBehaviourSpecDraft({
        registryDir: env.registryDir,
        spec: draft(env, {
          revision: 2,
          expectedBehaviours: [{ criterionId: 'not-a-criterion', behaviour: 'x' }],
        }),
        identity: 'verifier-1',
      }),
    )
    expect(unknownCriterion.code).toBe(ATLAS_CODES.verificationSpecInvalid)
    const overwrite = refusal(() =>
      saveBehaviourSpecDraft({
        registryDir: env.registryDir,
        spec: draft(env),
        identity: 'verifier-1',
      }),
    )
    expect(overwrite.code).toBe(ATLAS_CODES.verificationSpecInvalid)
    const second = saveBehaviourSpecDraft({
      registryDir: env.registryDir,
      spec: draft(env, { revision: 2, summary: 'second revision' }),
      identity: 'verifier-1',
      now: () => new Date(ISO),
    })
    expect(second.revision).toBe(2)
    expect(loadBehaviourSpec(env.registryDir, 'F-001', 1)?.summary).not.toBe('second revision')
  })

  it('records owner approval for the spec and material decisions with identity, timestamps and evidence revision, and freezes as verifier', () => {
    const env = setup()
    saveBehaviourSpecDraft({
      registryDir: env.registryDir,
      spec: draft(env),
      identity: 'verifier-1',
      now: () => new Date(ISO),
    })
    const notOwner = refusal(() =>
      approveBehaviourSpec({
        registryDir: env.registryDir,
        itemId: 'F-001',
        revision: 1,
        identity: 'verifier-1',
        now: () => new Date(ISO),
      }),
    )
    expect(notOwner.code).toBe(ATLAS_CODES.identityDenied)
    const unapprovedFreeze = refusal(() =>
      freezeBehaviourSpec({
        registryDir: env.registryDir,
        itemId: 'F-001',
        revision: 1,
        identity: 'verifier-1',
        workspace: env.workspace,
        now: () => new Date(ISO),
      }),
    )
    expect(unapprovedFreeze.code).toBe(ATLAS_CODES.verificationSpecNotApproved)
    const approved = approveBehaviourSpec({
      registryDir: env.registryDir,
      itemId: 'F-001',
      revision: 1,
      identity: 'owner',
      by: 'owner',
      evidenceRevision: 'criteria:2:spec:1',
      now: () => new Date(ISO),
    })
    expect(approved.approval).toMatchObject({
      revision: 1,
      by: 'owner',
      at: ISO,
      evidenceRevision: 'criteria:2:spec:1',
    })
    expect(approved.approval?.gateRecord).toMatchObject({
      identityId: 'owner',
      identityKind: 'owner',
      criteriaRevision: 2,
      evidenceRevision: 'criteria:2:spec:1',
      decision: 'behavioural specification approved',
    })
    expect(approved.materialDecisions[0]?.approval).toMatchObject({
      by: 'owner',
      at: ISO,
      evidenceRevision: 'criteria:2:spec:1',
    })
    expect(approved.materialDecisions[0]?.approval?.gateRecord?.decision).toContain(
      'material business decision approved',
    )
    expect('approval' in (approved.referenceFixtures[0] ?? {})).toBe(false)
    const agentFreeze = refusal(() =>
      freezeBehaviourSpec({
        registryDir: env.registryDir,
        itemId: 'F-001',
        revision: 1,
        identity: 'agent-1',
        workspace: env.workspace,
      }),
    )
    expect(agentFreeze.code).toBe(ATLAS_CODES.verifierRequired)
    const frozen = freezeBehaviourSpec({
      registryDir: env.registryDir,
      itemId: 'F-001',
      revision: 1,
      identity: 'verifier-1',
      workspace: env.workspace,
      now: () => new Date(ISO),
    })
    expect(frozen.specDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(frozen.sourceEvidenceDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(frozen.referenceProvenance).toEqual({
      inferredFromSpecification: 1,
      observedFromSource: 1,
    })
    expect(frozen.frozenBy).toMatchObject({ identityId: 'verifier-1', identityKind: 'verifier' })
    const loaded = loadFrozenSpec(env.registryDir, 'F-001', 2)
    expect(loaded?.freeze.specDigest).toBe(frozen.specDigest)
  })

  it('escalates ambiguous behaviour, conflicting evidence and intentional deviations, and blocks approval and freeze until the owner resolves them', () => {
    const env = setup()
    saveBehaviourSpecDraft({
      registryDir: env.registryDir,
      spec: draft(env, {
        escalations: [
          {
            id: 'esc-ambiguous',
            kind: 'ambiguous-behaviour',
            description: 'whether an empty name returns an empty string or a space',
            criterionIds: ['handles-empty'],
          },
          {
            id: 'esc-conflict',
            kind: 'conflicting-evidence',
            description: 'the docstring and implementation disagree on trimming',
            evidence: ['agent-desk:File/src/app.py'],
          },
          {
            id: 'esc-deviation',
            kind: 'intentional-deviation',
            description: 'target might add a prefix not in source',
          },
        ],
      }),
      identity: 'verifier-1',
      now: () => new Date(ISO),
    })
    const blocked = refusal(() =>
      approveBehaviourSpec({
        registryDir: env.registryDir,
        itemId: 'F-001',
        revision: 1,
        identity: 'owner',
        now: () => new Date(ISO),
      }),
    )
    expect(blocked.code).toBe(ATLAS_CODES.verificationSpecEscalated)
    expect(blocked.why).toContain('esc-ambiguous')
    expect(blocked.why).toContain('esc-conflict')
    expect(blocked.why).toContain('esc-deviation')
    const notOwnerResolve = refusal(() =>
      resolveSpecEscalation({
        registryDir: env.registryDir,
        itemId: 'F-001',
        revision: 1,
        escalationId: 'esc-ambiguous',
        resolution: 'return the empty name unchanged',
        identity: 'verifier-1',
      }),
    )
    expect(notOwnerResolve.code).toBe(ATLAS_CODES.identityDenied)
    for (const [escalationId, resolution] of [
      ['esc-ambiguous', 'return the empty name unchanged'],
      ['esc-conflict', 'implementation is authoritative'],
      ['esc-deviation', 'no intentional deviation is approved'],
    ] as const) {
      resolveSpecEscalation({
        registryDir: env.registryDir,
        itemId: 'F-001',
        revision: 1,
        escalationId,
        resolution,
        identity: 'owner',
        by: 'owner',
        evidenceRevision: 'criteria:2:spec:1',
        now: () => new Date(ISO),
      })
    }
    const approved = approveBehaviourSpec({
      registryDir: env.registryDir,
      itemId: 'F-001',
      revision: 1,
      identity: 'owner',
      by: 'owner',
      now: () => new Date(ISO),
    })
    expect(
      approved.escalations.every(
        (entry) => entry.status === 'resolved' && entry.resolvedBy?.identityKind === 'owner',
      ),
    ).toBe(true)
    const frozen = freezeBehaviourSpec({
      registryDir: env.registryDir,
      itemId: 'F-001',
      revision: 1,
      identity: 'verifier-1',
      workspace: env.workspace,
      now: () => new Date(ISO),
    })
    expect(frozen.specRevision).toBe(1)
  })

  it('refuses false source-equivalence claims, unsigned observed references and escaping pinned paths', () => {
    const env = setup()
    const inferredClaim = refusal(() =>
      saveBehaviourSpecDraft({
        registryDir: env.registryDir,
        spec: draft(env, {
          referenceFixtures: [
            {
              id: 'bad-claim',
              criterionIds: ['greets-name'],
              output: 'ada\n',
              provenance: 'inferred-from-specification',
              equivalenceClaim: 'independently-observed-from-source',
            },
          ],
        }),
        identity: 'verifier-1',
      }),
    )
    expect(inferredClaim.code).toBe(ATLAS_CODES.verificationSpecInvalid)
    const unsignedObserved = refusal(() =>
      saveBehaviourSpecDraft({
        registryDir: env.registryDir,
        spec: draft(env, {
          referenceFixtures: [
            {
              id: 'unsigned',
              criterionIds: ['greets-name'],
              output: 'ada\n',
              provenance: 'observed-from-source',
            },
          ],
        }),
        identity: 'verifier-1',
      }),
    )
    expect(unsignedObserved.code).toBe(ATLAS_CODES.verificationSpecInvalid)
    const escaping = refusal(() =>
      saveBehaviourSpecDraft({
        registryDir: env.registryDir,
        spec: draft(env, {
          sourceEvidence: [
            { pointer: 'agent-desk:File/../secret', path: '../secret', sha256: env.sourceHash },
          ],
        }),
        identity: 'verifier-1',
      }),
    )
    expect(escaping.code).toBe(ATLAS_CODES.verificationSpecInvalid)
  })

  it('verifies pinned source evidence read-only and refuses mismatched, missing or escaping exports', () => {
    const env = setup()
    const verified = verifyPinnedSourceEvidence({
      workspace: env.workspace,
      entries: [
        {
          pointer: 'agent-desk:File/src/app.py',
          path: 'src/app.py',
          sha256: env.sourceHash,
          commit: env.commit,
        },
      ],
    })
    expect(verified.exportDir).not.toBeNull()
    expect(readFileSync(env.sourcePath, 'utf8')).toBe('def greet(name):\n    return name\n')
    const mismatch = refusal(() =>
      verifyPinnedSourceEvidence({
        workspace: env.workspace,
        entries: [
          {
            pointer: 'agent-desk:File/src/app.py',
            path: 'src/app.py',
            sha256: '0'.repeat(64),
            commit: env.commit,
          },
        ],
      }),
    )
    expect(mismatch.code).toBe(ATLAS_CODES.acceptanceSourceMismatch)
    const missing = refusal(() =>
      verifyPinnedSourceEvidence({
        workspace: env.workspace,
        entries: [
          {
            pointer: 'agent-desk:File/src/nope.py',
            path: 'src/nope.py',
            sha256: env.sourceHash,
            commit: env.commit,
          },
        ],
      }),
    )
    expect(missing.code).toBe(ATLAS_CODES.acceptanceSourceUnresolved)
    writeFileSync(env.sourcePath, 'tampered\n')
    const freeze = refusal(() => {
      saveBehaviourSpecDraft({
        registryDir: env.registryDir,
        spec: draft(env, { revision: 1 }),
        identity: 'verifier-1',
      })
      // draft hashes no longer match because env.sourceHash is the original
      approveBehaviourSpec({
        registryDir: env.registryDir,
        itemId: 'F-001',
        revision: 1,
        identity: 'owner',
      })
      return freezeBehaviourSpec({
        registryDir: env.registryDir,
        itemId: 'F-001',
        revision: 1,
        identity: 'verifier-1',
        workspace: env.workspace,
      })
    })
    expect(freeze.code).toBe(ATLAS_CODES.acceptanceSourceMismatch)
  })

  it('refuses a specification tampered after freeze and keeps the source untouched', () => {
    const env = setup()
    saveBehaviourSpecDraft({
      registryDir: env.registryDir,
      spec: draft(env),
      identity: 'verifier-1',
    })
    approveBehaviourSpec({
      registryDir: env.registryDir,
      itemId: 'F-001',
      revision: 1,
      identity: 'owner',
      by: 'owner',
      now: () => new Date(ISO),
    })
    freezeBehaviourSpec({
      registryDir: env.registryDir,
      itemId: 'F-001',
      revision: 1,
      identity: 'verifier-1',
      workspace: env.workspace,
      now: () => new Date(ISO),
    })
    const specPath = join(env.registryDir, 'acceptance', 'specs', 'F-001', 'v1.json')
    const tampered = JSON.parse(readFileSync(specPath, 'utf8')) as Record<string, unknown>
    tampered.summary = 'changed after freeze'
    writeFileSync(specPath, `${JSON.stringify(tampered, null, 2)}\n`)
    const load = refusal(() => loadFrozenSpec(env.registryDir, 'F-001', 2))
    expect(load.code).toBe(ATLAS_CODES.verificationSpecTampered)
    expect(readFileSync(env.sourcePath, 'utf8')).toBe('def greet(name):\n    return name\n')
  })

  it('refuses traversal, absolute, backslash and conflicting entry commits and escaping export junctions', () => {
    const env = setup()
    const liveFile = join(env.root, 'agent-desk', 'src', 'app.py')
    mkdirSync(join(env.root, 'agent-desk', 'src'), { recursive: true })
    writeFileSync(liveFile, 'def greet(name):\n    return name\n')
    const liveHash = sha256Hex(readFileSync(liveFile))
    for (const commit of ['../../..', 'C:\\outside', 'a/b', '..\\..', 'bad commit']) {
      const error = refusal(() =>
        verifyPinnedSourceEvidence({
          workspace: env.workspace,
          entries: [
            {
              pointer: 'fake',
              path: 'agent-desk/src/app.py',
              sha256: liveHash,
              commit,
            },
          ] as never,
        }),
      )
      expect(error.code).toBe(ATLAS_CODES.acceptanceSourceUnresolved)
    }
    const conflict = refusal(() =>
      verifyPinnedSourceEvidence({
        workspace: env.workspace,
        entries: [
          {
            pointer: 'agent-desk:File/src/app.py',
            path: 'src/app.py',
            sha256: env.sourceHash,
            commit: env.commit,
          },
          {
            pointer: 'agent-desk:File/src/app.py',
            path: 'src/app.py',
            sha256: env.sourceHash,
            commit: 'def5678',
          },
        ],
      }),
    )
    expect(conflict.code).toBe(ATLAS_CODES.acceptanceSourceUnresolved)
    const escapingLink = join(env.root, '.atlas', 'repos', 'agent-desk', 'evil')
    symlinkSync(
      join(env.root, 'agent-desk'),
      escapingLink,
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const junctionError = refusal(() =>
      verifyPinnedSourceEvidence({
        workspace: env.workspace,
        entries: [
          {
            pointer: 'live',
            path: 'src/app.py',
            sha256: liveHash,
            commit: 'evil',
          },
        ],
      }),
    )
    expect(junctionError.code).toBe(ATLAS_CODES.acceptanceSourceUnresolved)
    const valid = verifyPinnedSourceEvidence({
      workspace: env.workspace,
      entries: [
        {
          pointer: 'agent-desk:File/src/app.py',
          path: 'src/app.py',
          sha256: env.sourceHash,
          commit: env.commit,
        },
        {
          pointer: 'agent-desk:File/src/app.py',
          path: 'src/app.py',
          sha256: env.sourceHash,
        },
      ],
    })
    expect(valid.commit).toBe(env.commit)
  })

  it('rejects forged observed source references and accepts bound observed and inferred provenance', () => {
    const env = setup()
    const forged = refusal(() =>
      saveBehaviourSpecDraft({
        registryDir: env.registryDir,
        spec: draft(env, {
          referenceFixtures: [
            {
              id: 'f1',
              criterionIds: ['greets-name'],
              output: 'made up',
              provenance: 'observed-from-source',
              sourceEvidence: 'nonexistent:File/does-not-exist',
              equivalenceClaim: 'independently-observed-from-source',
            },
          ],
        }),
        identity: 'verifier-1',
      }),
    )
    expect(forged.code).toBe(ATLAS_CODES.verificationSpecInvalid)
    const bound = saveBehaviourSpecDraft({
      registryDir: env.registryDir,
      spec: draft(env, {
        referenceFixtures: [
          {
            id: 'bound-observed',
            criterionIds: ['greets-name'],
            output: 'ada\n',
            provenance: 'observed-from-source',
            sourceEvidence: 'agent-desk:File/src/app.py',
            equivalenceClaim: 'independently-observed-from-source',
          },
          {
            id: 'inferred',
            criterionIds: ['handles-empty'],
            output: '\n',
            provenance: 'inferred-from-specification',
          },
        ],
      }),
      identity: 'verifier-1',
    })
    expect(bound.referenceFixtures[0]?.provenance).toBe('observed-from-source')
    approveBehaviourSpec({
      registryDir: env.registryDir,
      itemId: 'F-001',
      revision: 1,
      identity: 'owner',
      by: 'owner',
      now: () => new Date(ISO),
    })
    const frozen = freezeBehaviourSpec({
      registryDir: env.registryDir,
      itemId: 'F-001',
      revision: 1,
      identity: 'verifier-1',
      workspace: env.workspace,
      now: () => new Date(ISO),
    })
    expect(frozen.referenceProvenance).toEqual({
      inferredFromSpecification: 1,
      observedFromSource: 1,
    })
  })
})
