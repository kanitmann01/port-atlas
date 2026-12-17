import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { disposeAbsorbedItem, recordAbsorption } from '../core/absorption/store.ts'
import { sha256Hex } from '../core/acceptance/specification.ts'
import { qualifyProductProofWrite } from '../core/board/qualification.ts'
import { addIdentity, loadIdentityStore } from '../core/identity/store.ts'
import { proofDigest } from '../core/proof/digest.ts'
import { assignQueuedItem, enqueueItem } from '../core/queue/store.ts'
import { requirePortItem, savePortItem } from '../core/registry/items.ts'
import type { IndependentAcceptance, PortItem, ProofRecord } from '../shared/contracts.ts'
import {
  acceptanceEvidenceFixture,
  authoritativeValidationFixture,
  legacyProofQualification,
  writeAcceptanceSuiteFixture,
} from '../testing/acceptance-fixture.ts'
import { createSeam, git, parseJson, runInProcess, type Seam } from './seam.test-utils.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const seams: Seam[] = []

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

interface VerifySetup {
  seam: Seam
  ownerCredential: string
  verifierCredential: string
  agentCredential: string
  verifierId: string
  itemId: string
  worktreePath: string
  sourceHash: string
  portedPath: string
  sourceExportFile: string
  sourceFile: string
}

function withCredential(seam: Seam, credential: string): NodeJS.ProcessEnv {
  return { ...seam.env, ATLAS_IDENTITY_CREDENTIAL: credential }
}

async function setupVerification(
  options: {
    itemId?: string
    extraItem?: boolean
    suiteCases?:
      | 'pass'
      | 'fail'
      | 'missing-coverage'
      | 'mutates-real-tree'
      | 'mutates-combined'
      | 'empty-dirs'
      | 'escaping-links'
      | 'mode-production'
      | 'mode-protected'
      | 'log-conflict'
    suiteItems?: string[]
    referenceMode?: 'inferred' | 'observed' | 'unbound'
    mutationTargets?: Array<
      | 'config'
      | 'item'
      | 'spec'
      | 'freeze'
      | 'suite-file'
      | 'suite-manifest'
      | 'live-source'
      | 'export'
    >
  } = {},
): Promise<VerifySetup> {
  const seam = createSeam()
  seams.push(seam)
  const itemId = options.itemId ?? 'F-001'
  const init = await runInProcess(seam, [
    'init',
    '--source',
    seam.source,
    '--target',
    seam.target,
    '--owner',
    'acme',
    '--json',
  ])
  expect(init.code, init.stderr).toBe(0)
  const ownerCredential = parseJson<{ ownerCredential?: string }>(init).ownerCredential ?? ''
  expect(ownerCredential).toBeTruthy()
  const registryDir = join(seam.workspace, 'registry')
  const verifierId = 'verifier-1'
  const verifierCredential = addIdentity({
    registryDir,
    credential: ownerCredential,
    id: verifierId,
    kind: 'verifier',
  }).credential
  const agentCredential = addIdentity({
    registryDir,
    credential: ownerCredential,
    id: 'agent-1',
    kind: 'agent',
  }).credential
  const criteria = {
    revision: 1,
    entries: [
      {
        id: 'greets-name',
        tier: 'tier2' as const,
        currentBehaviour: 'greet returns the name',
        expectedBehaviour: 'greet returns the name',
        evidence: ['agent-desk:File/src/app.py'],
      },
      {
        id: 'handles-empty',
        tier: 'tier3' as const,
        currentBehaviour: 'empty name is preserved',
        expectedBehaviour: 'empty name is preserved',
        evidence: ['agent-desk:File/src/app.py'],
      },
    ],
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
  savePortItem(registryDir, {
    schemaVersion: 1,
    id: itemId,
    title: 'Port greet',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/src/app.py'],
    links: [],
    tickets: [],
    criteria,
    proof: {
      behaviourChecks: [],
      tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
        tier,
        outcome: 'matched' as const,
        sourcePointer: `s-${tier}`,
        targetPointer: `t-${tier}`,
      })),
      exceptions: [],
    },
  })
  if (options.extraItem === true) {
    savePortItem(registryDir, {
      schemaVersion: 1,
      id: 'F-002',
      title: 'Other unit',
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/other.py'],
      links: [],
      tickets: [],
      criteria: {
        revision: 1,
        entries: [
          {
            id: 'other-behaviour',
            tier: 'tier2',
            currentBehaviour: 'other returns value',
            expectedBehaviour: 'other returns value',
            evidence: ['agent-desk:File/src/other.py'],
          },
        ],
        advisorNotes: [],
        approval: { revision: 1, by: 'owner', at: ISO },
      },
    })
  }
  enqueueItem({ registryDir, itemId })
  assignQueuedItem({
    registryDir,
    itemId,
    agentId: 'agent-1',
    targetPath: seam.target,
    sourcePath: seam.source,
  })
  const cacheDir = join(seam.workspace, '.atlas')
  const portingRunId = 'run-20261213T000000Z-verify01'
  const worktreePath = join(cacheDir, 'port-worktrees', `${itemId}-${portingRunId}`)
  const baseCommit = git(seam.target, 'rev-parse', 'HEAD')
  git(seam.target, 'worktree', 'add', '-b', `port/${itemId}-${portingRunId}`, worktreePath, 'HEAD')
  const portedPath = join(worktreePath, 'src', 'ported.ts')
  writeFileSync(
    portedPath,
    "export function greet(name: string): string {\n  return name\n}\nexport const greeting = greet('x') + greet('y')\n",
  )
  const runFolder = join(cacheDir, 'runs', portingRunId)
  mkdirSync(runFolder, { recursive: true })
  writeFileSync(
    join(runFolder, 'outcome.json'),
    `${JSON.stringify(
      {
        runId: portingRunId,
        itemId,
        agentId: 'agent-1',
        runnerName: 'claude',
        model: null,
        outcome: 'succeeded',
        worktreePath,
        branch: `port/${itemId}-${portingRunId}`,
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
  )
  const validationScript = join(seam.root, 'validate.cjs')
  writeFileSync(validationScript, "console.log('validate ok')\n")
  const passScript = join(seam.root, 'pass.cjs')
  writeFileSync(
    passScript,
    "console.log('# pass 1');\nconsole.log('# fail 0');\nconsole.log('# skipped 0')\n",
  )
  const configPath = join(seam.workspace, 'atlas.config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
  config.porting = {
    authoritativeImplementation: {
      sources: { include: ['src/**/*.ts'], exclude: ['src/**/*.test.ts'] },
      validationCommands: [{ id: 'validate', argv: [process.execPath, validationScript] }],
      generatedArtifacts: [],
      runtimeTwins: { patterns: ['**/*.js'] },
    },
  }
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)

  // Pinned source export fixture (read-only evidence the spec hashes).
  const sourceCommit = 'abc1234'
  const sourceExportDir = join(cacheDir, 'repos', 'agent-desk', sourceCommit)
  mkdirSync(join(sourceExportDir, 'src'), { recursive: true })
  const sourceExportFile = join(sourceExportDir, 'src', 'app.py')
  writeFileSync(sourceExportFile, 'def greet(name):\n    return name\n')
  const sourceFile = join(seam.source, 'src', 'app.py')
  mkdirSync(join(seam.source, 'src'), { recursive: true })
  writeFileSync(sourceFile, 'def greet(name):\n    return name\n')
  const sourceHash = sha256Hex(readFileSync(sourceExportFile))

  // Implementation proof: run the real prove seam as the holder.
  const proven = await runInProcess(
    seam,
    [
      'run',
      'prove',
      '--item',
      itemId,
      '--test-command',
      process.execPath,
      '--test-command',
      passScript,
      '--json',
    ],
    withCredential(seam, agentCredential),
  )
  expect(proven.code, proven.stderr).toBe(0)
  const provenJson = parseJson<{ card: { column: string }; outcome: string }>(proven)
  expect(provenJson.outcome).toBe('passed')
  expect(provenJson.card.column).toBe('blocked')

  // Behavioural specification draft, owner approval and verifier freeze.
  const specPath = join(seam.root, 'spec.json')
  writeFileSync(
    specPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        itemId,
        revision: 1,
        criteriaRevision: 1,
        summary: 'greet returns the supplied name, including empty',
        sourceEvidence: [
          {
            pointer: 'agent-desk:File/src/app.py',
            path: 'src/app.py',
            sha256: sourceHash,
            commit: sourceCommit,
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
        referenceFixtures:
          options.referenceMode === 'observed'
            ? [
                {
                  id: 'greet-fixture',
                  criterionIds: ['greets-name'],
                  output: 'ok\n',
                  provenance: 'observed-from-source',
                  sourceEvidence: 'agent-desk:File/src/app.py',
                  equivalenceClaim: 'independently-observed-from-source',
                  deterministic: true,
                },
              ]
            : [
                {
                  id: 'greet-fixture',
                  criterionIds: ['greets-name'],
                  output: 'ok\n',
                  provenance: 'inferred-from-specification',
                  deterministic: true,
                },
              ],
        materialDecisions: [
          {
            id: 'terminal-newline',
            description: 'a terminal newline is not observable output',
            rationale: 'reference fixture compares normalized lines',
          },
        ],
        escalations: [],
      },
      null,
      2,
    )}\n`,
  )
  const drafted = await runInProcess(
    seam,
    [
      'acceptance',
      'spec-draft',
      '--item',
      itemId,
      '--file',
      specPath,
      '--identity',
      verifierId,
      '--json',
    ],
    withCredential(seam, verifierCredential),
  )
  expect(drafted.code, drafted.stderr).toBe(0)
  const approved = await runInProcess(
    seam,
    [
      'acceptance',
      'spec-approve',
      '--item',
      itemId,
      '--revision',
      '1',
      '--identity',
      'owner',
      '--by',
      'owner',
      '--evidence-revision',
      'criteria:1:spec:1',
      '--json',
    ],
    withCredential(seam, ownerCredential),
  )
  expect(approved.code, approved.stderr).toBe(0)
  const frozen = await runInProcess(
    seam,
    [
      'acceptance',
      'spec-freeze',
      '--item',
      itemId,
      '--revision',
      '1',
      '--identity',
      verifierId,
      '--json',
    ],
    withCredential(seam, verifierCredential),
  )
  expect(frozen.code, frozen.stderr).toBe(0)

  // Suite draft folder.
  const suiteDir = join(seam.root, `suite-${itemId}`)
  mkdirSync(suiteDir, { recursive: true })
  const checkScript = `const { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const mode = process.argv[2] || 'positive'
const source = readFileSync('src/ported.ts', 'utf8')
if (!source.includes('greet')) {
  console.error('missing greet in target')
  process.exit(2)
}
if (mode === 'fail') {
  console.log('boom')
  process.exit(1)
}
if (mode === 'mutate-real') {
  writeFileSync(process.argv[3], 'mutated by suite\\n')
  const root = join(process.argv[3], '..', '..')
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  writeFileSync(join(root, 'node_modules', 'evil-ignored.txt'), 'ignored mutation\\n')
  process.exit(0)
}
if (mode === 'precreate-log') {
  const runFolder = join(process.env.ATLAS_TARGET_PATH, '..')
  const logPath = join(runFolder, 'case-log-conflict.log')
  try {
    symlinkSync(process.argv[3], logPath)
  } catch {
    writeFileSync(logPath, 'occupied')
  }
  process.exit(0)
}
if (mode === 'mutate-paths') {
  for (const target of process.argv.slice(3)) writeFileSync(target, 'mutated by suite\\n')
  process.exit(0)
}
if (mode === 'tree-ops') {
  const { dirname } = require('node:path')
  for (const op of process.argv.slice(3)) {
    const [kind, path, target] = op.split('|')
    if (kind === 'file') {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'mutated by suite\\n')
    } else if (kind === 'empty') {
      mkdirSync(path, { recursive: true })
    } else if (kind === 'link') {
      mkdirSync(dirname(path), { recursive: true })
      try {
        symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        symlinkSync(target, path)
      }
    }
  }
  process.exit(0)
}
if (mode === 'chmod-paths') {
  const modeValue = Number.parseInt(process.argv[3], 8)
  for (const target of process.argv.slice(4)) chmodSync(target, modeValue)
  process.exit(0)
}
if (mode === 'write-sandbox') {
  writeFileSync('sandbox-marker.txt', 'sandbox only\\n')
  process.exit(0)
}
if (mode === 'write-suite-snapshot') {
  writeFileSync(join(process.env.ATLAS_SUITE_PATH, 'snapshot-marker.txt'), 'snapshot only\\n')
  writeFileSync(join(process.env.ATLAS_SUITE_FILES, 'check.cjs'), '// snapshot edit\\n')
  writeFileSync(join(process.env.ATLAS_SUITE_PATH, 'manifest.sha256'), 'snapshot hash\\n')
  process.exit(0)
}
if (mode === 'env-check') {
  for (const key of ['ATLAS_OWNER_CREDENTIAL', 'GH_TOKEN', 'ATLAS_SECRET']) {
    if (process.env[key] !== undefined) {
      console.error('leaked ' + key)
      process.exit(3)
    }
  }
  process.exit(0)
}
if (mode === 'boundary') {
  process.stdout.write('ok\\n')
  process.exit(0)
}
process.stdout.write('checked ' + mode + '\\n')
`
  writeFileSync(join(suiteDir, 'check.cjs'), checkScript)
  const suiteItems = options.suiteItems ?? [itemId]
  const scopeItems = suiteItems.map((id) => ({ itemId: id, criteriaRevision: 1 }))
  const allRefs = [
    { itemId, criterionId: 'greets-name' },
    { itemId, criterionId: 'handles-empty' },
    ...(suiteItems.includes('F-002') ? [{ itemId: 'F-002', criterionId: 'other-behaviour' }] : []),
  ]
  const mode = options.suiteCases ?? 'pass'
  const targetPathMap: Record<string, string> = {
    config: join(seam.workspace, 'atlas.config.json'),
    item: join(registryDir, 'items', `${itemId}.json`),
    spec: join(registryDir, 'acceptance', 'specs', itemId, 'v1.json'),
    freeze: join(registryDir, 'acceptance', 'freezes', `${itemId}.json`),
    'suite-file': join(registryDir, 'acceptance', 'suites', 'SUITE-1', 'v1', 'files', 'check.cjs'),
    'suite-manifest': join(registryDir, 'acceptance', 'suites', 'SUITE-1', 'v1', 'suite.json'),
    'live-source': sourceFile,
    export: sourceExportFile,
  }
  const mutationMode =
    process.platform === 'win32'
      ? '0444'
      : (statSync(portedPath).mode & 0o7777) === 0o755
        ? '0644'
        : '0755'
  const mutationCase =
    options.mutationTargets === undefined || options.mutationTargets.length === 0
      ? []
      : [
          {
            id: 'mutates-protected',
            kind: 'cross-module',
            criterionRefs: allRefs,
            command: [
              'node',
              '{suiteFiles}/check.cjs',
              'mutate-paths',
              ...options.mutationTargets.map((key) => targetPathMap[key] as string),
            ],
          },
        ]
  const referenceCase =
    options.referenceMode === 'observed'
      ? {
          output: 'ok\n',
          provenance: 'observed-from-source',
          sourceEvidence: 'agent-desk:File/src/app.py',
          equivalenceClaim: 'independently-observed-from-source',
          deterministic: true,
        }
      : options.referenceMode === 'unbound'
        ? {
            output: 'ok\n',
            provenance: 'observed-from-source',
            sourceEvidence: 'agent-desk:File/does-not-exist',
            equivalenceClaim: 'independently-observed-from-source',
            deterministic: true,
          }
        : {
            output: 'ok\n',
            provenance: 'inferred-from-specification',
            deterministic: true,
          }
  const cases =
    mode === 'missing-coverage'
      ? [
          {
            id: 'positive-case',
            kind: 'positive',
            criterionRefs: [{ itemId, criterionId: 'greets-name' }],
            command: ['node', '{suiteFiles}/check.cjs', 'positive'],
          },
        ]
      : mode === 'mutates-real-tree'
        ? [
            {
              id: 'mutating-case',
              kind: 'cross-module',
              criterionRefs: allRefs,
              command: [process.execPath, '{suiteFiles}/check.cjs', 'mutate-real', portedPath],
            },
          ]
        : mode === 'mutates-combined' || mode === 'empty-dirs' || mode === 'escaping-links'
          ? [
              {
                id: mode,
                kind: 'cross-module',
                criterionRefs: allRefs,
                command: [
                  process.execPath,
                  '{suiteFiles}/check.cjs',
                  'tree-ops',
                  ...(mode === 'mutates-combined'
                    ? [
                        `file|${portedPath}`,
                        `file|${join(worktreePath, 'node_modules', 'evil-ignored.txt')}`,
                        `empty|${join(worktreePath, 'empty-new-dir')}`,
                        `file|${targetPathMap.config}`,
                        `file|${targetPathMap.item}`,
                        `file|${targetPathMap.spec}`,
                        `file|${targetPathMap.freeze}`,
                        `file|${targetPathMap['suite-file']}`,
                        `file|${targetPathMap['live-source']}`,
                        `file|${targetPathMap.export}`,
                        `empty|${join(registryDir, 'empty-new-dir')}`,
                        `empty|${join(seam.source, 'empty-new-dir')}`,
                        `empty|${join(sourceExportDir, 'empty-new-dir')}`,
                        `link|${join(worktreePath, 'escape-link')}|${seam.target}`,
                        `link|${join(seam.source, 'escape-link')}|${seam.target}`,
                        `link|${join(sourceExportDir, 'escape-link')}|${seam.target}`,
                        `link|${join(registryDir, 'escape-link')}|${seam.target}`,
                      ]
                    : mode === 'empty-dirs'
                      ? [
                          `empty|${join(worktreePath, 'empty-new-dir')}`,
                          `empty|${join(registryDir, 'empty-new-dir')}`,
                          `empty|${join(seam.source, 'empty-new-dir')}`,
                          `empty|${join(sourceExportDir, 'empty-new-dir')}`,
                        ]
                      : [
                          `link|${join(worktreePath, 'escape-link')}|${seam.target}`,
                          `link|${join(seam.source, 'escape-link')}|${seam.target}`,
                          `link|${join(sourceExportDir, 'escape-link')}|${seam.target}`,
                          `link|${join(registryDir, 'escape-link')}|${seam.target}`,
                        ]),
                ],
              },
            ]
          : mode === 'mode-production'
            ? [
                {
                  id: 'mode-production',
                  kind: 'cross-module',
                  criterionRefs: allRefs,
                  command: [
                    process.execPath,
                    '{suiteFiles}/check.cjs',
                    'chmod-paths',
                    mutationMode,
                    portedPath,
                  ],
                },
              ]
            : mode === 'mode-protected'
              ? [
                  {
                    id: 'mode-protected',
                    kind: 'cross-module',
                    criterionRefs: allRefs,
                    command: [
                      process.execPath,
                      '{suiteFiles}/check.cjs',
                      'chmod-paths',
                      mutationMode,
                      targetPathMap.config,
                      targetPathMap.item,
                      targetPathMap.spec,
                      targetPathMap.freeze,
                      targetPathMap['suite-file'],
                      targetPathMap['live-source'],
                      targetPathMap.export,
                    ],
                  },
                ]
              : mode === 'log-conflict'
                ? [
                    {
                      id: 'log-conflict',
                      kind: 'error-contract',
                      criterionRefs: allRefs,
                      command: [
                        process.execPath,
                        '{suiteFiles}/check.cjs',
                        'precreate-log',
                        sourceFile,
                      ],
                    },
                  ]
                : [
                    {
                      id: 'positive-both',
                      kind: 'positive',
                      criterionRefs: allRefs,
                      command: ['node', '{suiteFiles}/check.cjs', 'positive'],
                    },
                    {
                      id: 'negative-empty',
                      kind: 'negative',
                      criterionRefs: [{ itemId, criterionId: 'handles-empty' }],
                      command: ['node', '{suiteFiles}/check.cjs', 'negative'],
                    },
                    {
                      id: 'boundary-reference',
                      kind: 'boundary',
                      criterionRefs: [{ itemId, criterionId: 'greets-name' }],
                      command: ['node', '{suiteFiles}/check.cjs', 'boundary'],
                      reference: referenceCase,
                    },
                    {
                      id: 'state-transition',
                      kind: 'state-transition',
                      criterionRefs: [{ itemId, criterionId: 'greets-name' }],
                      command: ['node', '{suiteFiles}/check.cjs', 'state'],
                    },
                    {
                      id: 'error-contract',
                      kind: 'error-contract',
                      criterionRefs: [{ itemId, criterionId: 'handles-empty' }],
                      command: ['node', '{suiteFiles}/check.cjs', 'error'],
                    },
                    {
                      id: 'cross-module',
                      kind: 'cross-module',
                      criterionRefs: allRefs,
                      command: ['node', '{suiteFiles}/check.cjs', 'write-sandbox'],
                    },
                    {
                      id: 'capability-both',
                      kind: 'capability',
                      criterionRefs: allRefs,
                      command: ['node', '{suiteFiles}/check.cjs', 'capability'],
                    },
                    {
                      id: 'suite-snapshot-write',
                      kind: 'integration',
                      criterionRefs: [{ itemId, criterionId: 'greets-name' }],
                      command: ['node', '{suiteFiles}/check.cjs', 'write-suite-snapshot'],
                    },
                    {
                      id: 'env-isolation',
                      kind: 'integration',
                      criterionRefs: [{ itemId, criterionId: 'handles-empty' }],
                      command: ['node', '{suiteFiles}/check.cjs', 'env-check'],
                    },
                    ...mutationCase,
                    ...(mode === 'fail'
                      ? [
                          {
                            id: 'explodes',
                            kind: 'integration',
                            criterionRefs: [{ itemId, criterionId: 'greets-name' }],
                            command: ['node', '{suiteFiles}/check.cjs', 'fail'],
                          },
                        ]
                      : []),
                  ]
  writeFileSync(
    join(suiteDir, 'suite.json'),
    `${JSON.stringify(
      {
        title: 'Greeting acceptance suite',
        scope: { items: scopeItems },
        cases,
      },
      null,
      2,
    )}\n`,
  )
  const authored = await runInProcess(
    seam,
    [
      'acceptance',
      'suite-author',
      '--suite',
      'SUITE-1',
      '--from',
      suiteDir,
      '--identity',
      verifierId,
      '--json',
    ],
    withCredential(seam, verifierCredential),
  )
  expect(authored.code, authored.stderr).toBe(0)
  return {
    seam,
    ownerCredential,
    verifierCredential,
    agentCredential,
    verifierId,
    itemId,
    worktreePath,
    sourceHash,
    portedPath,
    sourceExportFile,
    sourceFile,
  }
}

function identityArgs(
  setup: VerifySetup,
  credential: string,
  identity = setup.verifierId,
): string[] {
  return ['--identity', identity, '--identity-credential', credential]
}

function expectGone(path: string): void {
  let present = true
  try {
    lstatSync(path)
  } catch {
    present = false
  }
  expect(present, `${path} should not exist`).toBe(false)
}

function expectNoVerifyLeftovers(seam: Seam): void {
  const cacheDir = join(seam.workspace, '.atlas')
  if (!existsSync(cacheDir)) return
  expect(readdirSync(cacheDir).filter((name) => name.startsWith('.verify-protect-'))).toEqual([])
  const acceptanceDir = join(cacheDir, 'acceptance')
  if (!existsSync(acceptanceDir)) return
  for (const name of readdirSync(acceptanceDir)) {
    expectGone(join(acceptanceDir, name, 'target-snapshot'))
    expectGone(join(acceptanceDir, name, 'suite-snapshots'))
  }
}

describe('atlas run verify and independent acceptance (seam)', () => {
  it('refuses an implementation agent as verifier and a verifier as implementation holder', async () => {
    const setup = await setupVerification()
    const agentTry = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      setup.itemId,
      ...identityArgs(setup, setup.agentCredential, 'agent-1'),
    ])
    expect(agentTry.code).toBe(1)
    expect(agentTry.stderr).toContain('ATLAS_VERIFIER_REQUIRED')
    expect(
      requirePortItem(join(setup.seam.workspace, 'registry'), setup.itemId).proof
        ?.independentAcceptance,
    ).toBeUndefined()
    const noIdentity = await runInProcess(setup.seam, ['run', 'verify', '--item', setup.itemId])
    expect(noIdentity.code).toBe(1)
    expect(noIdentity.stderr).toContain('ATLAS_VERIFIER_REQUIRED')
    const verifierCredential = setup.verifierCredential
    const proveAsVerifier = await runInProcess(
      setup.seam,
      [
        'run',
        'prove',
        '--item',
        setup.itemId,
        '--identity',
        setup.verifierId,
        '--test-command',
        process.execPath,
        '--test-command',
        join(setup.seam.root, 'pass.cjs'),
      ],
      withCredential(setup.seam, verifierCredential),
    )
    expect(proveAsVerifier.code).toBe(1)
    expect(proveAsVerifier.stderr).toMatch(/ATLAS_VERIFIER|ATLAS_IDENTITY_DENIED/)
  }, 120000)

  it('blocks done without independent acceptance, then passes both-evidence gate and records bound evidence', async () => {
    const setup = await setupVerification()
    const registryDir = join(setup.seam.workspace, 'registry')
    const itemBefore = readFileSync(join(registryDir, 'items', `${setup.itemId}.json`), 'utf8')
    const dry = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      setup.itemId,
      ...identityArgs(setup, setup.verifierCredential),
      '--dry-run',
    ])
    expect(dry.code, dry.stderr).toBe(0)
    expect(dry.stdout).toContain('dry-run F-001')
    expect(dry.stdout).toContain('SUITE-1 v1')
    expect(dry.stdout).toContain('source equivalence: inferred-from-specification')
    expect(readFileSync(join(registryDir, 'items', `${setup.itemId}.json`), 'utf8')).toBe(
      itemBefore,
    )

    const statusBefore = await runInProcess(setup.seam, [
      'status',
      '--item',
      setup.itemId,
      '--json',
    ])
    const factsBefore = parseJson<{
      item: { proofDigest: string; boardColumn: string; independentAcceptance: unknown }
    }>(statusBefore)
    expect(factsBefore.item.boardColumn).toBe('blocked')
    expect(factsBefore.item.independentAcceptance).toBeNull()
    const confirmBefore = await runInProcess(setup.seam, [
      'item',
      'confirm-done',
      setup.itemId,
      '--proof-digest',
      factsBefore.item.proofDigest,
      '--identity-credential',
      setup.ownerCredential,
    ])
    expect(confirmBefore.code).toBe(1)
    expect(confirmBefore.stderr).toContain('ATLAS_BOARD_GATE_BLOCKED')
    expect(confirmBefore.stderr).toContain('independent acceptance evidence is missing')

    const result = await runInProcess(
      setup.seam,
      [
        'run',
        'verify',
        '--item',
        setup.itemId,
        ...identityArgs(setup, setup.verifierCredential),
        '--json',
      ],
      {
        ...setup.seam.env,
        ATLAS_OWNER_CREDENTIAL: 'must-not-leak',
        GH_TOKEN: 'must-not-leak',
        ATLAS_SECRET: 'must-not-leak',
      },
    )
    expect(result.code, result.stderr).toBe(0)
    const verified = parseJson<{
      outcome: string
      verifierIdentityId: string
      evidence: IndependentAcceptance
      cases: Array<{ caseId: string; kind: string; outcome: string }>
      card: { column: string }
    }>(result)
    expect(verified.outcome).toBe('passed')
    expect(verified.verifierIdentityId).toBe(setup.verifierId)
    expect(verified.card.column).toBe('being-checked')
    expect(verified.evidence.verifier).toMatchObject({
      identityId: setup.verifierId,
      identityKind: 'verifier',
    })
    expect(verified.evidence.results.cases.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining([
        'positive',
        'negative',
        'boundary',
        'state-transition',
        'error-contract',
        'cross-module',
        'capability',
      ]),
    )
    expect(verified.evidence.sourceEquivalence).toBe('inferred-from-specification')
    expect(
      verified.evidence.criterionCoverage.map((entry) => `${entry.itemId}:${entry.criterionId}`),
    ).toEqual(expect.arrayContaining(['F-001:greets-name', 'F-001:handles-empty']))
    expect(
      verified.evidence.criterionCoverage.every(
        (entry) => entry.covered && entry.caseIds.length > 0,
      ),
    ).toBe(true)
    expect(verified.evidence.suite.manifestDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(verified.evidence.target.treeHash).toMatch(/^[0-9a-f]{64}$/)
    expect(verified.evidence.validationConfig.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(
      existsSync(join(setup.seam.workspace, '.atlas', 'acceptance', verified.evidence.evidenceId)),
    ).toBe(true)

    // Verifier commands ran in a sandbox; the production worktree and source
    // files stayed byte-identical and the sandbox marker never reached them.
    expect(readFileSync(setup.portedPath, 'utf8')).toContain('export function greet')
    expect(existsSync(join(setup.worktreePath, 'sandbox-marker.txt'))).toBe(false)
    expect(
      readFileSync(
        join(
          setup.seam.workspace,
          'registry',
          'acceptance',
          'suites',
          'SUITE-1',
          'v1',
          'files',
          'check.cjs',
        ),
        'utf8',
      ),
    ).toContain("if (mode === 'fail')")
    const runFolder = join(
      setup.seam.workspace,
      '.atlas',
      'acceptance',
      verified.evidence.evidenceId,
    )
    expect(existsSync(join(runFolder, 'suite-snapshots'))).toBe(false)
    expect(existsSync(join(runFolder, 'target-snapshot'))).toBe(false)
    expect(
      readdirSync(join(setup.seam.workspace, '.atlas')).filter((name) =>
        name.startsWith('.verify-protect-'),
      ),
    ).toEqual([])
    expect(existsSync(join(runFolder, 'case-positive-both.log'))).toBe(true)
    expect(readFileSync(setup.sourceFile, 'utf8')).toBe('def greet(name):\n    return name\n')
    expect(readFileSync(setup.sourceExportFile, 'utf8')).toBe('def greet(name):\n    return name\n')

    const item = requirePortItem(registryDir, setup.itemId)
    expect(item.proof?.behaviourChecks.length).toBeGreaterThan(0)
    expect(item.proof?.independentAcceptance?.evidenceId).toBe(verified.evidence.evidenceId)
    expect(item.proof?.authoritativeValidation?.implementationRevision.treeHash).toBe(
      verified.evidence.target.treeHash,
    )

    const statusAfter = await runInProcess(setup.seam, ['status', '--item', setup.itemId, '--json'])
    const factsAfter = parseJson<{
      item: {
        proofDigest: string
        boardColumn: string
        independentAcceptance: IndependentAcceptance | null
        proof: { behaviourChecks: unknown[] }
      }
    }>(statusAfter)
    expect(factsAfter.item.boardColumn).toBe('being-checked')
    expect(factsAfter.item.proof.behaviourChecks.length).toBeGreaterThan(0)
    expect(factsAfter.item.independentAcceptance?.results.outcome).toBe('passed')
    expect(factsAfter.item.independentAcceptance?.verifier.identityId).toBe(setup.verifierId)
    const statusPlain = await runInProcess(setup.seam, ['status', '--item', setup.itemId])
    expect(statusPlain.stdout).toContain('acceptance independent acceptance: passed')
    expect(statusPlain.stdout).toContain('distinct from implementation tests')

    // Owner confirmation now completes; both evidence kinds remain distinct.
    const confirmed = await runInProcess(setup.seam, [
      'item',
      'confirm-done',
      setup.itemId,
      '--proof-digest',
      factsAfter.item.proofDigest,
      '--identity-credential',
      setup.ownerCredential,
      '--json',
    ])
    expect(confirmed.code, confirmed.stderr).toBe(0)
    const finalItem = requirePortItem(registryDir, setup.itemId)
    expect(finalItem.proof?.ownerConfirmation?.by).toBeTruthy()
    expect(finalItem.proof?.ownerConfirmation?.gateRecord?.identityKind).toBe('owner')
    expect(finalItem.proof?.behaviourChecks.length).toBeGreaterThan(0)
    expect(finalItem.proof?.independentAcceptance?.results.outcome).toBe('passed')
  }, 120000)

  it('records failed independent acceptance evidence, reports it distinctly and keeps Done blocked', async () => {
    const setup = await setupVerification({ suiteCases: 'fail' })
    const result = await runInProcess(
      setup.seam,
      [
        'run',
        'verify',
        '--item',
        setup.itemId,
        ...identityArgs(setup, setup.verifierCredential),
        '--json',
      ],
      {
        ...setup.seam.env,
        ATLAS_OWNER_CREDENTIAL: 'must-not-leak',
        GH_TOKEN: 'must-not-leak',
        ATLAS_SECRET: 'must-not-leak',
      },
    )
    expect(result.code).toBe(1)
    const verified = parseJson<{
      outcome: string
      evidence: IndependentAcceptance
      card: { column: string; proofBlockers: string[] }
    }>(result)
    expect(verified.outcome).toBe('failed')
    expect(verified.evidence.results.outcome).toBe('failed')
    const failed = verified.evidence.results.cases.find((entry) => entry.caseId === 'explodes')
    expect(failed).toMatchObject({ outcome: 'failed', exitCode: 1 })
    expect(verified.card.column).toBe('blocked')
    expect(verified.card.proofBlockers.join(' ')).toContain(
      'independent acceptance evidence failed',
    )
    expect(verified.card.proofBlockers.join(' ')).toContain('explodes')
    const item = requirePortItem(join(setup.seam.workspace, 'registry'), setup.itemId)
    expect(item.proof?.independentAcceptance?.results.outcome).toBe('failed')
    expect(item.proof?.ownerConfirmation).toBeUndefined()
  }, 120000)

  it('refuses missing criterion coverage, tampered suite files and validation config drift without writing evidence', async () => {
    const missing = await setupVerification({ suiteCases: 'missing-coverage' })
    const before = readFileSync(
      join(missing.seam.workspace, 'registry', 'items', 'F-001.json'),
      'utf8',
    )
    const refused = await runInProcess(missing.seam, [
      'run',
      'verify',
      '--item',
      missing.itemId,
      ...identityArgs(missing, missing.verifierCredential),
    ])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('ATLAS_ACCEPTANCE_COVERAGE_MISSING')
    expect(
      readFileSync(join(missing.seam.workspace, 'registry', 'items', 'F-001.json'), 'utf8'),
    ).toBe(before)

    const tampered = await setupVerification()
    const suiteFile = join(
      tampered.seam.workspace,
      'registry',
      'acceptance',
      'suites',
      'SUITE-1',
      'v1',
      'files',
      'check.cjs',
    )
    writeFileSync(
      suiteFile,
      `${readFileSync(suiteFile, 'utf8')}\n// edited by implementation agent\n`,
    )
    const tamperRun = await runInProcess(tampered.seam, [
      'run',
      'verify',
      '--item',
      tampered.itemId,
      ...identityArgs(tampered, tampered.verifierCredential),
    ])
    expect(tamperRun.code).toBe(1)
    expect(tamperRun.stderr).toContain('ATLAS_ACCEPTANCE_SUITE_HASH_MISMATCH')
    expect(
      requirePortItem(join(tampered.seam.workspace, 'registry'), tampered.itemId).proof
        ?.independentAcceptance,
    ).toBeUndefined()

    const config = await setupVerification()
    const configPath = join(config.seam.workspace, 'atlas.config.json')
    const parsedConfig = JSON.parse(readFileSync(configPath, 'utf8')) as {
      porting: { authoritativeImplementation: { validationCommands: Array<{ argv: string[] }> } }
    }
    parsedConfig.porting.authoritativeImplementation.validationCommands[0] = {
      argv: [process.execPath, '-e', 'process.exit(0)'],
    }
    writeFileSync(configPath, `${JSON.stringify(parsedConfig, null, 2)}\n`)
    const configRun = await runInProcess(config.seam, [
      'run',
      'verify',
      '--item',
      config.itemId,
      ...identityArgs(config, config.verifierCredential),
    ])
    expect(configRun.code).toBe(1)
    expect(configRun.stderr).toContain('ATLAS_PROVING_VALIDATION_CONFIG_MISMATCH')
  }, 180000)

  it('supports capability-level cases spanning two migration units with explicit criterion traceability', async () => {
    const setup = await setupVerification({
      extraItem: true,
      suiteItems: ['F-001', 'F-002'],
    })
    const result = await runInProcess(
      setup.seam,
      [
        'run',
        'verify',
        '--item',
        setup.itemId,
        ...identityArgs(setup, setup.verifierCredential),
        '--json',
      ],
      {
        ...setup.seam.env,
        ATLAS_OWNER_CREDENTIAL: 'must-not-leak',
        GH_TOKEN: 'must-not-leak',
        ATLAS_SECRET: 'must-not-leak',
      },
    )
    expect(result.code, result.stderr).toBe(0)
    const verified = parseJson<{ evidence: IndependentAcceptance; outcome: string }>(result)
    expect(verified.outcome).toBe('passed')
    const coverage = verified.evidence.criterionCoverage
    expect(
      coverage.find((entry) => entry.itemId === 'F-002' && entry.criterionId === 'other-behaviour'),
    ).toMatchObject({
      criteriaRevision: 1,
      covered: true,
    })
    expect(
      verified.evidence.results.cases.find((entry) => entry.caseId === 'capability-both')
        ?.criterionRefs,
    ).toEqual(
      expect.arrayContaining([
        { itemId: 'F-001', criterionId: 'greets-name' },
        { itemId: 'F-002', criterionId: 'other-behaviour' },
      ]),
    )
  }, 120000)

  it('refuses a verifier suite command that mutates the production implementation worktree', async () => {
    const setup = await setupVerification({ suiteCases: 'mutates-real-tree' })
    const before = readFileSync(setup.portedPath, 'utf8')
    const result = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      setup.itemId,
      ...identityArgs(setup, setup.verifierCredential),
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_VERIFICATION_TREE_CHANGED')
    const item = requirePortItem(join(setup.seam.workspace, 'registry'), setup.itemId)
    expect(item.proof?.independentAcceptance).toBeUndefined()
    // The production worktree was restored byte-for-byte, including removing
    // newly created ignored paths, and the evidence was refused.
    expect(readFileSync(setup.portedPath, 'utf8')).toBe(before)
    expect(existsSync(join(setup.worktreePath, 'node_modules', 'evil-ignored.txt'))).toBe(false)
    expect(existsSync(join(setup.worktreePath, 'node_modules'))).toBe(false)
    expectNoVerifyLeftovers(setup.seam)
  }, 120000)

  it('refuses mutations to protected workspace, suite, specification, pinned export and live source inputs', async () => {
    const setup = await setupVerification({
      mutationTargets: ['config', 'item', 'spec', 'freeze', 'suite-file', 'live-source', 'export'],
    })
    const registryDir = join(setup.seam.workspace, 'registry')
    const configPath = join(setup.seam.workspace, 'atlas.config.json')
    const protectedPaths = [
      configPath,
      join(registryDir, 'items', `${setup.itemId}.json`),
      join(registryDir, 'acceptance', 'specs', setup.itemId, 'v1.json'),
      join(registryDir, 'acceptance', 'freezes', `${setup.itemId}.json`),
      join(registryDir, 'acceptance', 'suites', 'SUITE-1', 'v1', 'files', 'check.cjs'),
      join(registryDir, 'acceptance', 'suites', 'SUITE-1', 'v1', 'suite.json'),
      setup.sourceFile,
      setup.sourceExportFile,
    ]
    const bytesBefore = new Map(protectedPaths.map((path) => [path, readFileSync(path)]))
    const result = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      setup.itemId,
      ...identityArgs(setup, setup.verifierCredential),
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_ACCEPTANCE_INPUT_CHANGED')
    const why = result.stderr
    expect(why).toContain('workspace configuration')
    expect(why).toContain('registry item')
    expect(why).toContain('pinned source')
    expect(why).toContain('live source')
    expect(why).toContain('acceptance suite')
    expect(why).toContain('frozen specification')
    for (const [path, before] of bytesBefore) {
      expect(readFileSync(path), path).toEqual(before)
    }
    expect(result.stderr).toContain('restored byte-for-byte')
    expect(
      requirePortItem(join(setup.seam.workspace, 'registry'), setup.itemId).proof
        ?.independentAcceptance,
    ).toBeUndefined()
    expectNoVerifyLeftovers(setup.seam)
  }, 120000)

  it('restores every input together when production and protected trees are both mutated', async () => {
    const setup = await setupVerification({ suiteCases: 'mutates-combined' })
    const registryDir = join(setup.seam.workspace, 'registry')
    const cacheDir = join(setup.seam.workspace, '.atlas')
    const sourceExportDir = join(cacheDir, 'repos', 'agent-desk', 'abc1234')
    const protectedPaths = [
      setup.portedPath,
      join(setup.seam.workspace, 'atlas.config.json'),
      join(registryDir, 'items', `${setup.itemId}.json`),
      join(registryDir, 'acceptance', 'specs', setup.itemId, 'v1.json'),
      join(registryDir, 'acceptance', 'freezes', `${setup.itemId}.json`),
      join(registryDir, 'acceptance', 'suites', 'SUITE-1', 'v1', 'files', 'check.cjs'),
      setup.sourceFile,
      setup.sourceExportFile,
    ]
    const bytesBefore = new Map(protectedPaths.map((path) => [path, readFileSync(path)]))
    const directories = [
      join(setup.worktreePath, 'empty-new-dir'),
      join(setup.worktreePath, 'node_modules'),
      join(registryDir, 'empty-new-dir'),
      join(setup.seam.source, 'empty-new-dir'),
      join(sourceExportDir, 'empty-new-dir'),
    ]
    const links = [
      join(setup.worktreePath, 'escape-link'),
      join(setup.seam.source, 'escape-link'),
      join(sourceExportDir, 'escape-link'),
      join(registryDir, 'escape-link'),
    ]
    const result = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      setup.itemId,
      ...identityArgs(setup, setup.verifierCredential),
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_ACCEPTANCE_INPUT_CHANGED')
    expect(result.stderr).toContain('production worktree')
    expect(result.stderr).toContain('restored byte-for-byte')
    for (const [path, before] of bytesBefore) {
      expect(readFileSync(path), path).toEqual(before)
    }
    for (const directory of directories) expectGone(directory)
    for (const link of links) expectGone(link)
    expect(requirePortItem(registryDir, setup.itemId).proof?.independentAcceptance).toBeUndefined()
    expectNoVerifyLeftovers(setup.seam)
  }, 120000)

  it('detects and removes newly created empty directories in protected and production trees', async () => {
    const setup = await setupVerification({ suiteCases: 'empty-dirs' })
    const registryDir = join(setup.seam.workspace, 'registry')
    const sourceExportDir = join(setup.seam.workspace, '.atlas', 'repos', 'agent-desk', 'abc1234')
    const directories = [
      join(setup.worktreePath, 'empty-new-dir'),
      join(registryDir, 'empty-new-dir'),
      join(setup.seam.source, 'empty-new-dir'),
      join(sourceExportDir, 'empty-new-dir'),
    ]
    const before = {
      ported: readFileSync(setup.portedPath),
      source: readFileSync(setup.sourceFile),
      exported: readFileSync(setup.sourceExportFile),
    }
    const result = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      setup.itemId,
      ...identityArgs(setup, setup.verifierCredential),
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_ACCEPTANCE_INPUT_CHANGED')
    expect(result.stderr).toContain('restored byte-for-byte')
    for (const directory of directories) expectGone(directory)
    expect(readFileSync(setup.portedPath)).toEqual(before.ported)
    expect(readFileSync(setup.sourceFile)).toEqual(before.source)
    expect(readFileSync(setup.sourceExportFile)).toEqual(before.exported)
    expectNoVerifyLeftovers(setup.seam)
  }, 120000)

  it('detects and removes escaping symlinks or junctions in protected and production trees', async () => {
    const setup = await setupVerification({ suiteCases: 'escaping-links' })
    const registryDir = join(setup.seam.workspace, 'registry')
    const sourceExportDir = join(setup.seam.workspace, '.atlas', 'repos', 'agent-desk', 'abc1234')
    const links = [
      join(setup.worktreePath, 'escape-link'),
      join(setup.seam.source, 'escape-link'),
      join(sourceExportDir, 'escape-link'),
      join(registryDir, 'escape-link'),
    ]
    const before = {
      ported: readFileSync(setup.portedPath),
      source: readFileSync(setup.sourceFile),
      exported: readFileSync(setup.sourceExportFile),
    }
    const result = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      setup.itemId,
      ...identityArgs(setup, setup.verifierCredential),
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_ACCEPTANCE_INPUT_CHANGED')
    expect(result.stderr).toContain('restored byte-for-byte')
    for (const link of links) expectGone(link)
    expect(readFileSync(setup.portedPath)).toEqual(before.ported)
    expect(readFileSync(setup.sourceFile)).toEqual(before.source)
    expect(readFileSync(setup.sourceExportFile)).toEqual(before.exported)
    expectNoVerifyLeftovers(setup.seam)
  }, 120000)

  it('detects and restores a mode-only mutation in the production worktree', async () => {
    const setup = await setupVerification({ suiteCases: 'mode-production' })
    const beforeContent = readFileSync(setup.portedPath)
    const beforeMode = statSync(setup.portedPath).mode & 0o7777
    const targetMode = process.platform === 'win32' ? 0o444 : 0o755
    expect(beforeMode, 'fixture file mode must differ from the mutation mode').not.toBe(targetMode)
    if (process.platform !== 'win32') {
      expect(targetMode & 0o111).not.toBe(0)
    } else {
      expect(targetMode & 0o200).toBe(0)
    }
    const result = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      setup.itemId,
      ...identityArgs(setup, setup.verifierCredential),
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_VERIFICATION_TREE_CHANGED')
    expect(result.stderr).toContain('restored byte-for-byte')
    expect(readFileSync(setup.portedPath)).toEqual(beforeContent)
    expect(statSync(setup.portedPath).mode & 0o7777).toBe(beforeMode)
    expect(
      requirePortItem(join(setup.seam.workspace, 'registry'), setup.itemId).proof
        ?.independentAcceptance,
    ).toBeUndefined()
    expectNoVerifyLeftovers(setup.seam)
  }, 120000)

  it('detects and restores mode-only mutations in protected workspace, suite, source and export inputs', async () => {
    const setup = await setupVerification({ suiteCases: 'mode-protected' })
    const registryDir = join(setup.seam.workspace, 'registry')
    const paths = [
      join(setup.seam.workspace, 'atlas.config.json'),
      join(registryDir, 'items', `${setup.itemId}.json`),
      join(registryDir, 'acceptance', 'specs', setup.itemId, 'v1.json'),
      join(registryDir, 'acceptance', 'freezes', `${setup.itemId}.json`),
      join(registryDir, 'acceptance', 'suites', 'SUITE-1', 'v1', 'files', 'check.cjs'),
      setup.sourceFile,
      setup.sourceExportFile,
    ]
    const before = new Map(
      paths.map((path) => [
        path,
        { content: readFileSync(path), mode: statSync(path).mode & 0o7777 },
      ]),
    )
    const targetMode = process.platform === 'win32' ? 0o444 : 0o755
    for (const [path, state] of before) {
      expect(state.mode, `${path} fixture mode`).not.toBe(targetMode)
    }
    const result = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      setup.itemId,
      ...identityArgs(setup, setup.verifierCredential),
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_ACCEPTANCE_INPUT_CHANGED')
    expect(result.stderr).toContain('workspace configuration')
    expect(result.stderr).toContain('registry item')
    expect(result.stderr).toContain('frozen specification')
    expect(result.stderr).toContain('acceptance suite')
    expect(result.stderr).toContain('pinned source')
    expect(result.stderr).toContain('live source')
    expect(result.stderr).toContain('restored byte-for-byte')
    for (const [path, state] of before) {
      expect(readFileSync(path), path).toEqual(state.content)
      expect(statSync(path).mode & 0o7777, path).toBe(state.mode)
    }
    expect(requirePortItem(registryDir, setup.itemId).proof?.independentAcceptance).toBeUndefined()
    expectNoVerifyLeftovers(setup.seam)
  }, 120000)

  it('refuses a pre-created log path or symlink without writing through it and preserves target files', async () => {
    const setup = await setupVerification({ suiteCases: 'log-conflict' })
    const sourceBefore = readFileSync(setup.sourceFile)
    const portedBefore = readFileSync(setup.portedPath)
    const result = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      setup.itemId,
      ...identityArgs(setup, setup.verifierCredential),
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_ACCEPTANCE_LOG_CONFLICT')
    expect(readFileSync(setup.sourceFile)).toEqual(sourceBefore)
    expect(readFileSync(setup.portedPath)).toEqual(portedBefore)
    expect(
      requirePortItem(join(setup.seam.workspace, 'registry'), setup.itemId).proof
        ?.independentAcceptance,
    ).toBeUndefined()
    expectNoVerifyLeftovers(setup.seam)
  }, 120000)

  it('records honest observed source equivalence when a reference is bound to verified pinned source evidence', async () => {
    const setup = await setupVerification({ referenceMode: 'observed' })
    const result = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      setup.itemId,
      ...identityArgs(setup, setup.verifierCredential),
      '--json',
    ])
    expect(result.code, result.stderr).toBe(0)
    const verified = parseJson<{ evidence: IndependentAcceptance }>(result)
    expect(verified.evidence.sourceEquivalence).toBe('observed-from-source')
    expect(
      verified.evidence.referenceProvenance.some(
        (entry) => entry.sourceEvidence === 'agent-desk:File/src/app.py',
      ),
    ).toBe(true)
    expect(
      verified.evidence.referenceProvenance.some(
        (entry) =>
          entry.sourceEvidence === 'agent-desk:File/src/app.py' &&
          entry.equivalenceClaim === 'independently-observed-from-source',
      ),
    ).toBe(true)
  }, 120000)

  it('refuses an observed reference case that is not bound to the frozen specification pinned source evidence', async () => {
    const setup = await setupVerification({ referenceMode: 'unbound' })
    const result = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      setup.itemId,
      ...identityArgs(setup, setup.verifierCredential),
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_ACCEPTANCE_REFERENCE_UNBOUND')
    expect(
      requirePortItem(join(setup.seam.workspace, 'registry'), setup.itemId).proof
        ?.independentAcceptance,
    ).toBeUndefined()
  }, 120000)

  it('reports verifier identity and acceptance state in list, and reads historical proofs untouched', async () => {
    const setup = await setupVerification()
    const listed = await runInProcess(setup.seam, ['acceptance', 'list', '--json'])
    expect(listed.code).toBe(0)
    const list = parseJson<{
      suites: Array<{ suiteId: string; version: number; authoredBy: { identityId: string } }>
    }>(listed)
    expect(list.suites[0]).toMatchObject({
      suiteId: 'SUITE-1',
      version: 1,
      authoredBy: { identityId: setup.verifierId },
    })
    const store = loadIdentityStore(join(setup.seam.workspace, 'registry'))
    expect(store.identities.find((entry) => entry.id === setup.verifierId)?.kind).toBe('verifier')

    const historicalPath = join(setup.seam.workspace, 'registry', 'items', 'F-900.json')
    writeFileSync(
      historicalPath,
      `${JSON.stringify({
        schemaVersion: 1,
        id: 'F-900',
        title: 'Historical proof',
        area: 'Ask',
        parity: 'none',
        sourceNodeIds: ['agent-desk:File/src/app.py'],
        links: [],
        tickets: [],
        criteria: {
          revision: 1,
          entries: [
            {
              id: 'old-check',
              tier: 'tier2',
              currentBehaviour: 'old',
              expectedBehaviour: 'old',
              evidence: ['agent-desk:File/src/app.py'],
            },
          ],
          advisorNotes: [],
          approval: { revision: 1, by: 'owner', at: ISO },
        },
        proof: {
          behaviourChecks: [
            { kind: 'unit', name: 'old check', result: 'passed', evidence: 'old test log' },
          ],
          tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
            tier,
            outcome: 'matched',
            sourcePointer: `s-${tier}`,
            targetPointer: `t-${tier}`,
          })),
          exceptions: [],
          leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 0 },
          ownerConfirmation: { by: 'owner', at: ISO },
          qualification: legacyProofQualification(),
        },
      })}
`,
    )
    savePortItem(
      join(setup.seam.workspace, 'registry'),
      JSON.parse(readFileSync(historicalPath, 'utf8')) as never,
    )
    const historicalBefore = readFileSync(historicalPath, 'utf8')
    const untrusted = await runInProcess(setup.seam, ['status', '--item', 'F-900', '--json'])
    expect(untrusted.code, untrusted.stderr).toBe(0)
    const untrustedFacts = parseJson<{
      item: { status: string; boardColumn: string; independentAcceptance: unknown }
    }>(untrusted)
    expect(untrustedFacts.item.status).toBe('inreview')
    expect(untrustedFacts.item.boardColumn).toBe('blocked')
    expect(untrustedFacts.item.independentAcceptance).toBeNull()
    expect(readFileSync(historicalPath, 'utf8')).toBe(historicalBefore)

    const nonOwnerMigrate = await runInProcess(
      setup.seam,
      [
        'acceptance',
        'migrate-proof',
        '--item',
        'F-900',
        ...identityArgs(setup, setup.verifierCredential),
      ],
      withCredential(setup.seam, setup.verifierCredential),
    )
    expect(nonOwnerMigrate.code).toBe(1)
    expect(nonOwnerMigrate.stderr).toContain('ATLAS_IDENTITY_OWNER_REQUIRED')
    expect(readFileSync(historicalPath, 'utf8')).toBe(historicalBefore)

    const migrated = await runInProcess(
      setup.seam,
      [
        'acceptance',
        'migrate-proof',
        '--item',
        'F-900',
        '--identity',
        'owner',
        '--by',
        'owner',
        '--json',
      ],
      withCredential(setup.seam, setup.ownerCredential),
    )
    expect(migrated.code, migrated.stderr).toBe(0)
    const migration = parseJson<{
      qualification: { policy: string; writtenBy: string; entryId: string }
    }>(migrated)
    expect(migration.qualification).toMatchObject({
      policy: 'legacy-trusted-migration',
      writtenBy: 'migration',
    })
    expect(migration.qualification.entryId).toMatch(/^PQ-/)
    const events = readFileSync(join(setup.seam.workspace, 'registry', 'events.jsonl'), 'utf8')
    expect(events).toContain('proof.qualificationMigrated')
    expect(events).toContain('F-900')

    const read = await runInProcess(setup.seam, ['status', '--item', 'F-900', '--json'])
    expect(read.code, read.stderr).toBe(0)
    const facts = parseJson<{
      item: { status: string; boardColumn: string; independentAcceptance: unknown }
    }>(read)
    expect(facts.item.status).toBe('verified')
    expect(facts.item.boardColumn).toBe('done')
    expect(facts.item.independentAcceptance).toBeNull()
  }, 120000)

  it('keeps the verify return card blocked when a disposed absorption loses its supporting proof context', async () => {
    const setup = await setupVerification()
    const registryDir = join(setup.seam.workspace, 'registry')
    const absorbingBase: PortItem = {
      schemaVersion: 1,
      id: 'F-002',
      title: 'Absorbing item',
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/absorb.py'],
      links: [],
      tickets: [],
      criteria: {
        revision: 1,
        entries: [
          {
            id: 'A-1',
            tier: 'tier2',
            currentBehaviour: 'greets by name',
            expectedBehaviour: 'greets by name',
            evidence: ['agent-desk:File/src/app.py'],
          },
          {
            id: 'A-2',
            tier: 'tier3',
            currentBehaviour: 'empty name preserved',
            expectedBehaviour: 'empty name preserved',
            evidence: ['agent-desk:File/src/app.py'],
          },
        ],
        advisorNotes: [],
        approval: { revision: 1, by: 'owner', at: ISO },
      },
    }
    const evidence = acceptanceEvidenceFixture({
      itemId: 'F-002',
      criteriaRevision: 1,
      criteria: ['A-1', 'A-2'],
      suiteId: 'SUITE-ABSORB',
    })
    writeAcceptanceSuiteFixture(registryDir, evidence)
    const sealed = qualifyProductProofWrite({
      registryDir,
      itemId: 'F-002',
      actor: 'fixture',
      proof: {
        behaviourChecks: [
          { kind: 'unit', name: 'absorb check', result: 'passed', evidence: 'pr-absorb output' },
        ],
        tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
          tier,
          outcome: 'matched' as const,
          sourcePointer: 'agent-desk:' + tier,
          targetPointer: 'nexuus-bot:' + tier,
        })),
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 0 },
        authoritativeValidation: authoritativeValidationFixture(
          evidence.target,
          evidence.validationConfig.digest,
        ),
        independentAcceptance: evidence,
      },
    })
    savePortItem(registryDir, { ...absorbingBase, proof: sealed })
    const implementation = (sealed as ProofRecord).authoritativeValidation?.implementationRevision
    if (implementation === undefined) throw new Error('no binding')
    recordAbsorption({
      registryDir,
      itemId: 'F-001',
      absorbingItemId: 'F-002',
      targetRevision: {
        portingRunId: implementation.portingRunId,
        branch: implementation.branch,
        baseCommit: implementation.baseCommit,
        headCommit: implementation.headCommit,
        treeHash: implementation.treeHash,
      },
      proofDigest: proofDigest(sealed),
      criteria: [
        {
          criterionId: 'greets-name',
          coveredBy: [
            { criterionId: 'A-1', checkNames: ['absorb check'], evidence: ['pr-absorb output'] },
          ],
        },
        {
          criterionId: 'handles-empty',
          coveredBy: [
            { criterionId: 'A-2', checkNames: ['absorb check'], evidence: ['pr-absorb output'] },
          ],
        },
      ],
      decisionRef: 'shared:Decision/adr-a',
      by: 'owner',
      now: () => new Date(ISO),
    })
    disposeAbsorbedItem({
      registryDir,
      itemId: 'F-001',
      decisionRef: 'shared:Decision/adr-d',
      by: 'owner',
      now: () => new Date(ISO),
    })
    const absorbing = requirePortItem(registryDir, 'F-002') as PortItem
    const absorbingProof = absorbing.proof as ProofRecord
    const currentImplementation = absorbingProof.authoritativeValidation?.implementationRevision
    if (currentImplementation === undefined) throw new Error('no binding')
    savePortItem(registryDir, {
      ...absorbing,
      proof: {
        ...absorbingProof,
        authoritativeValidation: {
          ...absorbingProof.authoritativeValidation!,
          implementationRevision: {
            ...currentImplementation,
            headCommit: 'changed-head',
            treeHash: 'f'.repeat(64),
          },
        },
      },
    })
    const result = await runInProcess(setup.seam, [
      'run',
      'verify',
      '--item',
      'F-001',
      ...identityArgs(setup, setup.verifierCredential),
      '--json',
    ])
    expect(result.code, result.stderr).toBe(0)
    const verified = parseJson<{
      outcome: string
      card: { column: string; status: string; absorptionBlockers: string[] }
    }>(result)
    expect(verified.outcome).toBe('passed')
    expect(verified.card.column).toBe('blocked')
    expect(verified.card.status).not.toBe('skipped')
    expect(verified.card.absorptionBlockers.length).toBeGreaterThan(0)
  }, 120000)
})
