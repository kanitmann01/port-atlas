import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { addIdentity, ensureIdentityStore } from '../identity/store.ts'
import {
  authorAcceptanceSuite,
  findAcceptanceSuiteForItem,
  listAcceptanceSuites,
  loadAcceptanceSuite,
  suiteManifestDigest,
  suiteVersionDir,
} from './suites.ts'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  }
})

function registry(): { registryDir: string; ownerCredential: string; verifierCredential: string } {
  const root = mkdtempSync(join(tmpdir(), 'atlas-suite-'))
  dirs.push(root)
  const registryDir = join(root, 'registry')
  mkdirSync(join(registryDir, 'items'), { recursive: true })
  const owner = ensureIdentityStore(registryDir)
  const ownerCredential = owner.ownerCredential
  if (ownerCredential === undefined) throw new Error('owner credential expected')
  addIdentity({ registryDir, credential: ownerCredential, id: 'verifier-1', kind: 'verifier' })
  addIdentity({ registryDir, credential: ownerCredential, id: 'agent-1', kind: 'agent' })
  addIdentity({
    registryDir,
    credential: ownerCredential,
    id: 'delegate-1',
    kind: 'delegated-operator',
  })
  return { registryDir, ownerCredential, verifierCredential: '' }
}

function suiteInput(registryDir: string, overrides: Record<string, unknown> = {}) {
  return {
    registryDir,
    suiteId: 'SUITE-1',
    title: 'Greeting acceptance suite',
    scope: { items: [{ itemId: 'F-001', criteriaRevision: 2 }] },
    cases: [
      {
        id: 'negative-empty',
        title: 'empty name returns empty string',
        kind: 'negative',
        criterionRefs: [{ itemId: 'F-001', criterionId: 'handles-empty' }],
        command: ['node', '{suiteFiles}/case.cjs', 'negative'],
      },
      {
        id: 'boundary-long',
        title: 'boundary long name',
        kind: 'boundary',
        criterionRefs: [{ itemId: 'F-001', criterionId: 'greets-name' }],
        command: ['node', '{suiteFiles}/case.cjs', 'boundary'],
        expectedExitCode: 0,
        reference: {
          output: 'ada\n',
          provenance: 'inferred-from-specification',
          deterministic: true,
        },
      },
    ],
    files: [
      { path: 'case.cjs', content: 'process.exit(0)\n' },
      { path: 'fixtures/greet.txt', content: 'ada\n' },
    ],
    identity: 'verifier-1',
    now: () => new Date('2026-12-13T00:00:00.000Z'),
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

describe('verifier-owned acceptance suites', () => {
  it('stores a versioned manifest with suite version and file hashes, readable and integrity-checked', () => {
    const env = registry()
    const loaded = authorAcceptanceSuite(suiteInput(env.registryDir))
    expect(loaded.manifest.suiteId).toBe('SUITE-1')
    expect(loaded.manifest.version).toBe(1)
    expect(loaded.manifest.files.map((entry) => entry.path)).toEqual([
      'case.cjs',
      'fixtures/greet.txt',
    ])
    expect(loaded.manifest.files.every((entry) => /^[0-9a-f]{64}$/.test(entry.sha256))).toBe(true)
    expect(loaded.manifest.authoredBy).toMatchObject({
      identityId: 'verifier-1',
      identityKind: 'verifier',
    })
    expect(loaded.manifestDigest).toBe(suiteManifestDigest(loaded.manifest))
    const manifestPath = join(suiteVersionDir(env.registryDir, 'SUITE-1', 1), 'suite.json')
    expect(readFileSync(manifestPath, 'utf8')).toContain('"suiteId":"SUITE-1"')
    expect(readFileSync(`${loaded.filesDir}/case.cjs`, 'utf8')).toBe('process.exit(0)\n')
    expect(listAcceptanceSuites(env.registryDir)).toHaveLength(1)
    expect(listAcceptanceSuites(env.registryDir)[0]).toMatchObject({
      suiteId: 'SUITE-1',
      version: 1,
      caseCount: 2,
      fileCount: 2,
    })
    expect(findAcceptanceSuiteForItem(env.registryDir, 'F-001').manifest.version).toBe(1)
  })

  it('refuses implementation agents, delegated operators and the owner as suite authors', () => {
    const env = registry()
    for (const identity of ['agent-1', 'delegate-1', 'owner']) {
      const error = refusal(() => authorAcceptanceSuite(suiteInput(env.registryDir, { identity })))
      expect(error.code).toBe(ATLAS_CODES.verifierRequired)
    }
    expect(listAcceptanceSuites(env.registryDir)).toEqual([])
  })

  it('versions suites independently, refuses overwrite or delete of authored versions, and keeps old versions unchanged', () => {
    const env = registry()
    const first = authorAcceptanceSuite(suiteInput(env.registryDir))
    const second = authorAcceptanceSuite(
      suiteInput(env.registryDir, {
        version: 2,
        cases: [
          {
            id: 'capability-both',
            kind: 'capability',
            criterionRefs: [
              { itemId: 'F-001', criterionId: 'greets-name' },
              { itemId: 'F-001', criterionId: 'handles-empty' },
              { itemId: 'F-002', criterionId: 'other-behaviour' },
            ],
            command: ['node', '{suiteFiles}/case.cjs', 'capability'],
          },
        ],
        scope: {
          items: [
            { itemId: 'F-001', criteriaRevision: 2 },
            { itemId: 'F-002', criteriaRevision: 1 },
          ],
        },
        files: [{ path: 'case.cjs', content: 'process.exit(0) // v2\n' }],
      }),
    )
    expect(first.manifest.version).toBe(1)
    expect(second.manifest.version).toBe(2)
    expect(second.manifest.cases[0]?.criterionRefs).toHaveLength(3)
    expect(readFileSync(join(first.filesDir, 'case.cjs'), 'utf8')).toBe('process.exit(0)\n')
    for (const version of [1, 2]) {
      const overwrite = refusal(() =>
        authorAcceptanceSuite(suiteInput(env.registryDir, { version })),
      )
      expect(overwrite.code).toBe(ATLAS_CODES.acceptanceSuiteImmutable)
    }
    expect(loadAcceptanceSuite(env.registryDir, 'SUITE-1', 1).manifestDigest).toBe(
      first.manifestDigest,
    )
    expect(loadAcceptanceSuite(env.registryDir, 'SUITE-1').manifest.version).toBe(2)
  })

  it('refuses edited, deleted, extra or manifest-tampered suite files on load', () => {
    const env = registry()
    const loaded = authorAcceptanceSuite(suiteInput(env.registryDir))
    writeFileSync(join(loaded.filesDir, 'case.cjs'), 'process.exit(1)\n')
    expect(refusal(() => loadAcceptanceSuite(env.registryDir, 'SUITE-1')).code).toBe(
      ATLAS_CODES.acceptanceSuiteHashMismatch,
    )
    writeFileSync(join(loaded.filesDir, 'case.cjs'), 'process.exit(0)\n')
    rmSync(join(loaded.filesDir, 'fixtures', 'greet.txt'))
    expect(refusal(() => loadAcceptanceSuite(env.registryDir, 'SUITE-1')).code).toBe(
      ATLAS_CODES.acceptanceSuiteHashMismatch,
    )
    writeFileSync(join(loaded.filesDir, 'fixtures', 'greet.txt'), 'ada\n')
    writeFileSync(join(loaded.filesDir, 'extra.txt'), 'sneaky\n')
    expect(refusal(() => loadAcceptanceSuite(env.registryDir, 'SUITE-1')).code).toBe(
      ATLAS_CODES.acceptanceSuiteHashMismatch,
    )
    rmSync(join(loaded.filesDir, 'extra.txt'))
    const manifestPath = join(loaded.versionDir, 'suite.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    manifest.title = 'tampered title'
    writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`)
    expect(refusal(() => loadAcceptanceSuite(env.registryDir, 'SUITE-1')).code).toBe(
      ATLAS_CODES.acceptanceSuiteHashMismatch,
    )
  })

  it('refuses invalid scope traceability, unsafe paths and invalid provenance in suites', () => {
    const env = registry()
    const outsideScope = refusal(() =>
      authorAcceptanceSuite(
        suiteInput(env.registryDir, {
          cases: [
            {
              id: 'bad',
              kind: 'positive',
              criterionRefs: [{ itemId: 'F-999', criterionId: 'x' }],
              command: ['node', 'x.cjs'],
            },
          ],
        }),
      ),
    )
    expect(outsideScope.code).toBe(ATLAS_CODES.acceptanceSuiteInvalid)
    const duplicate = refusal(() =>
      authorAcceptanceSuite(
        suiteInput(env.registryDir, {
          cases: [
            {
              id: 'dup',
              kind: 'positive',
              criterionRefs: [{ itemId: 'F-001', criterionId: 'greets-name' }],
              command: ['node', 'x.cjs'],
            },
            {
              id: 'dup',
              kind: 'negative',
              criterionRefs: [{ itemId: 'F-001', criterionId: 'handles-empty' }],
              command: ['node', 'x.cjs'],
            },
          ],
        }),
      ),
    )
    expect(duplicate.code).toBe(ATLAS_CODES.acceptanceSuiteInvalid)
    const traversal = refusal(() =>
      authorAcceptanceSuite(
        suiteInput(env.registryDir, { files: [{ path: '../escape.cjs', content: 'x' }] }),
      ),
    )
    expect(traversal.code).toBe(ATLAS_CODES.acceptanceSuiteInvalid)
    const falseClaim = refusal(() =>
      authorAcceptanceSuite(
        suiteInput(env.registryDir, {
          cases: [
            {
              id: 'claim',
              kind: 'boundary',
              criterionRefs: [{ itemId: 'F-001', criterionId: 'greets-name' }],
              command: ['node', 'x.cjs'],
              reference: {
                output: 'ada',
                provenance: 'inferred-from-specification',
                equivalenceClaim: 'independently-observed-from-source',
              },
            },
          ],
        }),
      ),
    )
    expect(falseClaim.code).toBe(ATLAS_CODES.acceptanceSuiteInvalid)
    expect(listAcceptanceSuites(env.registryDir)).toEqual([])
  })

  it('refuses ambiguous suite selection when several suites cover one item', () => {
    const env = registry()
    authorAcceptanceSuite(suiteInput(env.registryDir, { suiteId: 'SUITE-A' }))
    authorAcceptanceSuite(suiteInput(env.registryDir, { suiteId: 'SUITE-B' }))
    const ambiguous = refusal(() => findAcceptanceSuiteForItem(env.registryDir, 'F-001'))
    expect(ambiguous.code).toBe(ATLAS_CODES.acceptanceSuiteUnknown)
    expect(ambiguous.why).toContain('SUITE-A')
    expect(findAcceptanceSuiteForItem(env.registryDir, 'F-001', 'SUITE-B').manifest.suiteId).toBe(
      'SUITE-B',
    )
  })
})
