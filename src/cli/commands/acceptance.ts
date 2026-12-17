import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import {
  approveBehaviourSpec,
  freezeBehaviourSpec,
  listBehaviourSpecRevisions,
  loadBehaviourSpec,
  loadFrozenSpec,
  resolveSpecEscalation,
  saveBehaviourSpecDraft,
} from '../../core/acceptance/specification.ts'
import {
  type AcceptanceSuiteFileInput,
  authorAcceptanceSuite,
  listAcceptanceSuites,
  loadAcceptanceSuite,
} from '../../core/acceptance/suites.ts'
import { migrateLegacyProofQualification } from '../../core/board/qualification.ts'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { loadIdentityStore } from '../../core/identity/store.ts'
import { proofDigest } from '../../core/proof/digest.ts'
import { findPortItem } from '../../core/registry/items.ts'
import { loadWorkspace } from '../../core/workspace/config.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import { authenticateCliIdentity } from '../identity-credentials.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

const CREDENTIAL_FLAGS = [
  'identity',
  'identity-credential',
  'credential',
  'credential-file',
] as const

function allowOnly(parsed: ParsedArgs, allowed: readonly string[]): void {
  for (const name of parsed.flags.keys()) {
    if (name === 'json' || name === 'help') continue
    if (!allowed.includes(name)) throw new UsageError(`Unknown flag for acceptance: --${name}`)
  }
}

function usage(): UsageError {
  return new UsageError(
    'Usage: atlas acceptance list|spec-draft|spec-resolve|spec-approve|spec-freeze|suite-author|suite-show|migrate-proof [options]',
    {
      why: 'the acceptance command names one action',
      fix: 'Run atlas acceptance list, spec-draft, spec-resolve, spec-approve, spec-freeze, suite-author, suite-show or migrate-proof with the documented flags',
    },
  )
}

function positiveInt(raw: string | undefined, flag: string): number {
  if (raw === undefined) {
    throw new UsageError(`atlas acceptance needs --${flag} <number>`)
  }
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    throw new UsageError(`--${flag} needs a positive whole number, got ${raw}`)
  }
  return value
}

function readJsonFile(path: string, label: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecInvalid,
      message: `${label} is not valid JSON`,
      why: `${path}: ${error instanceof Error ? error.message : String(error)}`,
      fix: `Fix ${label} so it is valid JSON, then retry`,
      preserved: 'nothing was changed',
    })
  }
}

function walkFiles(root: string, prefix = ''): string[] {
  const found: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) found.push(...walkFiles(join(root, entry.name), rel))
    else if (entry.isFile()) found.push(rel)
  }
  return found
}

export async function acceptanceCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const action = parsed.positionals[0]
  if (action === undefined || parsed.positionals.length !== 1) {
    if (action !== undefined) {
      throw new UsageError(`Unexpected argument for acceptance: ${parsed.positionals[1] ?? ''}`)
    }
    throw usage()
  }
  const workspace = loadWorkspace(io.cwd)
  const registryDir = workspace.registryDir

  if (action === 'list') {
    allowOnly(parsed, ['item', ...CREDENTIAL_FLAGS])
    const itemId = stringFlag(parsed, 'item')
    const suites = listAcceptanceSuites(registryDir)
    const item = itemId === undefined ? null : findPortItem(registryDir, itemId)
    if (itemId !== undefined && item === null) {
      throw new AtlasError({
        code: ATLAS_CODES.itemUnknown,
        message: `No port item ${itemId}`,
        why: 'The id is not in the registry items folder',
        fix: 'Read the item ids from the registry folder, then retry',
        preserved: 'nothing was changed',
      })
    }
    const specRevisions =
      itemId === undefined
        ? []
        : listBehaviourSpecRevisions(registryDir, itemId).map((revision) => ({
            revision,
            spec: loadBehaviourSpec(registryDir, itemId, revision),
          }))
    const frozen = itemId === undefined ? null : loadFrozenSpec(registryDir, itemId)
    const output = {
      suites,
      ...(itemId === undefined
        ? {}
        : {
            itemId,
            specRevisions: specRevisions.map((entry) => ({
              revision: entry.revision,
              criteriaRevision: entry.spec?.criteriaRevision ?? null,
              approved: entry.spec?.approval !== undefined,
              validationOnly: entry.spec?.validationOnly === true,
              escalationCount: entry.spec?.escalations.length ?? 0,
              openEscalations:
                entry.spec?.escalations.filter((candidate) => candidate.status !== 'resolved')
                  .length ?? 0,
            })),
            frozenSpec: frozen === null ? null : frozen.freeze,
            independentAcceptance: item?.proof?.independentAcceptance ?? null,
          }),
    }
    if (parsed.json) {
      io.stdout(JSON.stringify(output, null, 2))
    } else {
      if (suites.length === 0) {
        io.stdout('suites     none authored')
      } else {
        for (const suite of suites) {
          io.stdout(
            `suite      ${suite.suiteId} v${suite.version} "${suite.title}" cases ${suite.caseCount} files ${suite.fileCount} manifest sha256:${suite.manifestDigest} scope ${suite.scope.items.map((entry) => `${entry.itemId}@r${entry.criteriaRevision}`).join(',')} authored by ${suite.authoredBy.identityId}${suite.validationOnly === true ? ' (validation-only simulation)' : ''}`,
          )
        }
      }
      if (itemId !== undefined) {
        for (const revision of output.specRevisions ?? []) {
          io.stdout(
            `spec       ${itemId} v${revision.revision} criteria r${revision.criteriaRevision ?? '?'} ${revision.approved ? 'approved' : 'unapproved'} escalations ${revision.escalationCount}${revision.openEscalations === 0 ? '' : ` (${revision.openEscalations} unresolved)`}${revision.validationOnly === true ? ' (validation-only simulation)' : ''}`,
          )
        }
        if (frozen === null) {
          io.stdout(`frozen     ${itemId} no frozen behavioural specification`)
        } else {
          io.stdout(
            `frozen     ${itemId} spec v${frozen.freeze.specRevision} criteria r${frozen.freeze.criteriaRevision} sha256:${frozen.freeze.specDigest} frozen at ${frozen.freeze.frozenAt} by ${frozen.freeze.frozenBy.identityId}${frozen.freeze.validationOnly === true ? ' (validation-only simulation)' : ''}`,
          )
        }
        const acceptance = item?.proof?.independentAcceptance
        if (acceptance === undefined) {
          io.stdout(`acceptance ${itemId} no independent acceptance evidence recorded`)
        } else {
          io.stdout(
            `acceptance ${itemId} ${acceptance.results.outcome} suite ${acceptance.suite.suiteId} v${acceptance.suite.version} verifier ${acceptance.verifier.identityId} source equivalence ${acceptance.sourceEquivalence}${acceptance.validationOnly === true ? ' (validation-only simulation, not production evidence)' : ''} (distinct from implementation tests)`,
          )
        }
      }
    }
    return EXIT_OK
  }

  if (action === 'migrate-proof') {
    allowOnly(parsed, ['item', 'by', ...CREDENTIAL_FLAGS])
    const itemId = stringFlag(parsed, 'item')
    if (itemId === undefined) {
      throw new UsageError('atlas acceptance migrate-proof needs --item <id>')
    }
    const identity = authenticateCliIdentity({
      registryDir,
      parsed,
      io,
      store: loadIdentityStore(registryDir),
    })
    if (identity.kind !== 'owner') {
      throw new AtlasError({
        code: ATLAS_CODES.identityOwnerRequired,
        message: `Legacy proof qualification for ${itemId} requires the owner identity`,
        why: `the bound identity ${identity.id} is ${identity.kind}; legacy qualification is an owner-only migration`,
        fix: 'Authenticate as the owner identity with its credential',
        preserved: 'nothing was changed: no qualification record was written',
      })
    }
    const by = stringFlag(parsed, 'by') ?? identity.id
    const saved = migrateLegacyProofQualification({
      registryDir,
      itemId,
      identity,
      by,
    })
    const entryId = saved.proof?.qualification?.entryId ?? null
    if (parsed.json) {
      io.stdout(
        JSON.stringify(
          {
            itemId,
            action,
            qualification: saved.proof?.qualification ?? null,
            proofDigest: saved.proof === undefined ? null : proofDigest(saved.proof),
          },
          null,
          2,
        ),
      )
    } else {
      io.stdout(
        `qualified  ${itemId} legacy-trusted-migration entry ${entryId ?? '(already qualified)'} by ${by}`,
      )
    }
    return EXIT_OK
  }

  if (action === 'spec-draft') {
    allowOnly(parsed, ['item', 'file', ...CREDENTIAL_FLAGS])
    const itemId = stringFlag(parsed, 'item')
    const file = stringFlag(parsed, 'file')
    if (itemId === undefined || file === undefined) {
      throw new UsageError('atlas acceptance spec-draft needs --item <id> and --file <path>')
    }
    const raw = readJsonFile(resolve(io.cwd, file), 'behavioural specification draft')
    const identity = authenticateCliIdentity({
      registryDir,
      parsed,
      io,
      store: loadIdentityStore(registryDir),
    })
    const saved = saveBehaviourSpecDraft({
      registryDir,
      spec: raw,
      identity,
    })
    if (parsed.json) {
      io.stdout(JSON.stringify(saved, null, 2))
    } else {
      io.stdout(
        `spec       ${saved.itemId} v${saved.revision} drafted by ${identity.id} for criteria revision ${saved.criteriaRevision} (${saved.sourceEvidence.length} pinned source evidence, ${saved.expectedBehaviours.length} expected behaviour(s), ${saved.escalations.length} escalation(s))`,
      )
    }
    return EXIT_OK
  }

  if (action === 'spec-resolve') {
    allowOnly(parsed, [
      'item',
      'revision',
      'escalation',
      'resolution',
      'by',
      'evidence-revision',
      ...CREDENTIAL_FLAGS,
    ])
    const itemId = stringFlag(parsed, 'item')
    if (itemId === undefined)
      throw new UsageError('atlas acceptance spec-resolve needs --item <id>')
    const revision = positiveInt(stringFlag(parsed, 'revision'), 'revision')
    const escalationId = stringFlag(parsed, 'escalation')
    const resolution = stringFlag(parsed, 'resolution')
    if (escalationId === undefined || resolution === undefined) {
      throw new UsageError(
        'atlas acceptance spec-resolve needs --escalation <id> and --resolution <text>',
      )
    }
    const identity = authenticateCliIdentity({
      registryDir,
      parsed,
      io,
      store: loadIdentityStore(registryDir),
    })
    const by = stringFlag(parsed, 'by') ?? identity.id
    const saved = resolveSpecEscalation({
      registryDir,
      itemId,
      revision,
      escalationId,
      resolution,
      identity,
      by,
      ...(stringFlag(parsed, 'evidence-revision') === undefined
        ? {}
        : { evidenceRevision: stringFlag(parsed, 'evidence-revision') }),
    })
    if (parsed.json) io.stdout(JSON.stringify(saved, null, 2))
    else io.stdout(`escalation ${escalationId} resolved on ${itemId} spec v${revision} by ${by}`)
    return EXIT_OK
  }

  if (action === 'spec-approve') {
    allowOnly(parsed, ['item', 'revision', 'by', 'evidence-revision', ...CREDENTIAL_FLAGS])
    const itemId = stringFlag(parsed, 'item')
    if (itemId === undefined)
      throw new UsageError('atlas acceptance spec-approve needs --item <id>')
    const revision = positiveInt(stringFlag(parsed, 'revision'), 'revision')
    const identity = authenticateCliIdentity({
      registryDir,
      parsed,
      io,
      store: loadIdentityStore(registryDir),
    })
    const by = stringFlag(parsed, 'by') ?? identity.id
    const approved = approveBehaviourSpec({
      registryDir,
      itemId,
      revision,
      identity,
      by,
      ...(stringFlag(parsed, 'evidence-revision') === undefined
        ? {}
        : { evidenceRevision: stringFlag(parsed, 'evidence-revision') }),
    })
    if (parsed.json) io.stdout(JSON.stringify(approved, null, 2))
    else {
      io.stdout(
        `spec       ${itemId} v${revision} approved by ${approved.approval?.by ?? by} at ${approved.approval?.at ?? '-'}, ${approved.materialDecisions.length} material decision(s) approved`,
      )
    }
    return EXIT_OK
  }

  if (action === 'spec-freeze') {
    allowOnly(parsed, ['item', 'revision', ...CREDENTIAL_FLAGS])
    const itemId = stringFlag(parsed, 'item')
    if (itemId === undefined) throw new UsageError('atlas acceptance spec-freeze needs --item <id>')
    const revision = positiveInt(stringFlag(parsed, 'revision'), 'revision')
    const identity = authenticateCliIdentity({
      registryDir,
      parsed,
      io,
      store: loadIdentityStore(registryDir),
    })
    const record = freezeBehaviourSpec({
      registryDir,
      itemId,
      revision,
      identity,
      workspace,
    })
    if (parsed.json) io.stdout(JSON.stringify(record, null, 2))
    else {
      io.stdout(
        `frozen     ${itemId} spec v${record.specRevision} spec sha256:${record.specDigest} source sha256:${record.sourceEvidenceDigest} by ${record.frozenBy.identityId}`,
      )
    }
    return EXIT_OK
  }

  if (action === 'suite-author') {
    allowOnly(parsed, ['suite', 'suite-version', 'from', ...CREDENTIAL_FLAGS])
    const suiteId = stringFlag(parsed, 'suite')
    const from = stringFlag(parsed, 'from')
    if (suiteId === undefined || from === undefined) {
      throw new UsageError('atlas acceptance suite-author needs --suite <id> and --from <folder>')
    }
    const sourceDir = resolve(io.cwd, from)
    const manifestPath = join(sourceDir, 'suite.json')
    if (!existsSync(manifestPath)) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceSuiteInvalid,
        message: `Acceptance suite draft ${manifestPath} does not exist`,
        why: `${sourceDir} has no suite.json draft naming title, scope and cases`,
        fix: 'Create the suite draft folder with suite.json and its test files, then retry',
        preserved: 'nothing was changed: no suite version was written',
      })
    }
    const draft = readJsonFile(manifestPath, 'acceptance suite draft') as Record<string, unknown>
    const files: AcceptanceSuiteFileInput[] = walkFiles(sourceDir)
      .filter((rel) => rel !== 'suite.json')
      .sort()
      .map((rel) => ({
        path: rel.split(sep).join('/'),
        content: readFileSync(join(sourceDir, ...rel.split('/'))),
      }))
    const identity = authenticateCliIdentity({
      registryDir,
      parsed,
      io,
      store: loadIdentityStore(registryDir),
    })
    const versionFlag = stringFlag(parsed, 'suite-version')
    const draftVersion =
      typeof draft.version === 'number' && Number.isInteger(draft.version)
        ? draft.version
        : undefined
    const version =
      versionFlag === undefined ? draftVersion : positiveInt(versionFlag, 'suite-version')
    const loaded = authorAcceptanceSuite({
      registryDir,
      suiteId,
      ...(version === undefined ? {} : { version }),
      ...(typeof draft.title === 'string' ? { title: draft.title } : {}),
      scope: draft.scope as never,
      cases: draft.cases,
      files,
      identity,
    })
    if (parsed.json) {
      io.stdout(
        JSON.stringify(
          {
            suiteId: loaded.manifest.suiteId,
            version: loaded.manifest.version,
            manifestDigest: loaded.manifestDigest,
            manifest: loaded.manifest,
            versionDir: loaded.versionDir,
          },
          null,
          2,
        ),
      )
    } else {
      io.stdout(
        `suite      ${loaded.manifest.suiteId} v${loaded.manifest.version} authored by ${identity.id}: ${loaded.manifest.cases.length} case(s), ${loaded.manifest.files.length} file(s), manifest sha256:${loaded.manifestDigest}`,
      )
    }
    return EXIT_OK
  }

  if (action === 'suite-show') {
    allowOnly(parsed, ['suite', 'suite-version', ...CREDENTIAL_FLAGS])
    const suiteId = stringFlag(parsed, 'suite')
    if (suiteId === undefined) {
      throw new UsageError('atlas acceptance suite-show needs --suite <id>')
    }
    const versionFlag = stringFlag(parsed, 'suite-version')
    const loaded = loadAcceptanceSuite(
      registryDir,
      suiteId,
      versionFlag === undefined ? undefined : positiveInt(versionFlag, 'suite-version'),
    )
    if (parsed.json) {
      io.stdout(
        JSON.stringify(
          {
            suiteId: loaded.manifest.suiteId,
            version: loaded.manifest.version,
            manifestDigest: loaded.manifestDigest,
            manifest: loaded.manifest,
            versionDir: loaded.versionDir,
          },
          null,
          2,
        ),
      )
    } else {
      io.stdout(
        `suite      ${loaded.manifest.suiteId} v${loaded.manifest.version} "${loaded.manifest.title}" cases ${loaded.manifest.cases.length} files ${loaded.manifest.files.length} manifest sha256:${loaded.manifestDigest}`,
      )
      for (const testCase of loaded.manifest.cases) {
        io.stdout(
          `case       ${testCase.id} ${testCase.kind} -> ${testCase.criterionRefs.map((ref) => `${ref.itemId}:${ref.criterionId}`).join(', ')}`,
        )
      }
    }
    return EXIT_OK
  }

  throw usage()
}
