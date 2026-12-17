import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  type AcceptanceSuiteManifest,
  type AcceptanceSuiteScope,
  acceptanceSuiteManifestSchema,
  type FileHash,
} from '../../shared/contracts.ts'
import { asJson } from '../../shared/json.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import {
  type Authorization,
  authorizeAction,
  eventIdentityFields,
  gateRecordFor,
  type ResolvedIdentity,
} from '../identity/store.ts'
import { canonicalJson } from '../proof/digest.ts'
import { isPathInsideOrEqual } from '../queue/job-sheet.ts'
import { writeJsonAtomic } from '../registry/write.ts'
import { acceptanceDir, SUITES_DIR, sha256Hex } from './specification.ts'

export const SUITE_MANIFEST_FILE = 'suite.json'
export const SUITE_MANIFEST_HASH_FILE = 'manifest.sha256'
export const SUITE_FILES_FOLDER = 'files'

const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export function suitesDir(registryDir: string): string {
  return join(acceptanceDir(registryDir), SUITES_DIR)
}

export function suiteRootDir(registryDir: string, suiteId: string): string {
  assertSuiteId(suiteId)
  return join(suitesDir(registryDir), suiteId)
}

export function suiteVersionDir(registryDir: string, suiteId: string, version: number): string {
  assertSuiteId(suiteId)
  if (!Number.isInteger(version) || version < 1) {
    throw suiteInvalid('suite version', `version must be a positive whole number, got ${version}`)
  }
  return join(suiteRootDir(registryDir, suiteId), `v${version}`)
}

export function suiteFilesDir(registryDir: string, suiteId: string, version: number): string {
  return join(suiteVersionDir(registryDir, suiteId, version), SUITE_FILES_FOLDER)
}

function assertSuiteId(suiteId: string): void {
  if (!SAFE_TOKEN.test(suiteId)) {
    throw suiteInvalid(
      'suite id',
      `suite id ${JSON.stringify(suiteId)} must start with a letter or digit and contain only letters, digits, dots, hyphens and underscores`,
    )
  }
}

function suiteInvalid(message: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.acceptanceSuiteInvalid,
    message: `The acceptance suite is not valid: ${message}`,
    why,
    fix: 'Author a valid acceptance suite with explicit criterion-level traceability and safe file paths',
    preserved: 'nothing was changed: no suite version was written',
  })
}

function suiteUnknown(suiteId: string, version?: number): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.acceptanceSuiteUnknown,
    message:
      version === undefined
        ? `No acceptance suite ${suiteId} exists`
        : `No acceptance suite ${suiteId} version ${version} exists`,
    why: `registry/acceptance/suites/${suiteId}${version === undefined ? '' : `/v${version}`} has no manifest`,
    fix: 'Author the suite as a verifier identity first, or name the suite id and version that exist',
    preserved: 'nothing was changed: the acceptance suites were only read',
  })
}

export function suiteManifestDigest(manifest: AcceptanceSuiteManifest): string {
  return sha256Hex(canonicalJson(manifest))
}

/** Every stored version of one suite, ascending. Missing suite means empty. */
export function listAcceptanceSuiteVersions(registryDir: string, suiteId: string): number[] {
  const dir = suiteRootDir(registryDir, suiteId)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .map((name) => /^v(\d+)$/.exec(name)?.[1])
    .filter((value): value is string => value !== undefined)
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value > 0)
    .sort((a, b) => a - b)
}

function walkFiles(root: string, prefix = ''): string[] {
  if (!existsSync(root)) return []
  const found: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const full = join(root, entry.name)
    if (entry.isDirectory()) found.push(...walkFiles(full, rel))
    else if (entry.isFile()) found.push(rel)
  }
  return found
}

function fileSha256(path: string): string {
  return sha256Hex(readFileSync(path))
}

export interface LoadedAcceptanceSuite {
  manifest: AcceptanceSuiteManifest
  manifestDigest: string
  versionDir: string
  filesDir: string
}

/**
 * Verify a suite version on disk: the manifest hash sidecar must match the
 * parsed manifest, every recorded file must exist with its exact hash inside
 * `files/`, and no extra or deleted file may sit there. An edited or deleted
 * suite is refused coded instead of silently counting as evidence.
 */
export function verifyAcceptanceSuiteIntegrity(loaded: {
  manifest: AcceptanceSuiteManifest
  manifestDigest: string
  versionDir: string
  filesDir: string
}): void {
  const { manifest, manifestDigest, versionDir, filesDir } = loaded
  const expectedDigest = suiteManifestDigest(manifest)
  if (expectedDigest !== manifestDigest) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceSuiteHashMismatch,
      message: `Acceptance suite ${manifest.suiteId} v${manifest.version} manifest changed after authoring`,
      why: `recorded manifest digest ${manifestDigest} differs from the current ${expectedDigest}`,
      fix: 'Restore the authored suite version unchanged, or author a new suite version as the verifier',
      preserved: 'nothing was changed: the suite was only read',
    })
  }
  const rootEntries = readdirSync(versionDir).sort()
  const unexpectedRoot = rootEntries.filter(
    (entry) =>
      entry !== SUITE_MANIFEST_FILE &&
      entry !== SUITE_MANIFEST_HASH_FILE &&
      entry !== SUITE_FILES_FOLDER,
  )
  if (unexpectedRoot.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceSuiteHashMismatch,
      message: `Acceptance suite ${manifest.suiteId} v${manifest.version} has unexpected files after authoring`,
      why: `unexpected entries in the suite version folder: ${unexpectedRoot.join(', ')}`,
      fix: 'Restore the authored suite version unchanged, or author a new suite version as the verifier',
      preserved: 'nothing was changed: the suite was only read',
    })
  }
  const filesRoot = resolve(filesDir)
  const actual = walkFiles(filesRoot).sort()
  const listed = manifest.files.map((entry) => entry.path).sort()
  const missing = listed.filter((entry) => !actual.includes(entry))
  const extra = actual.filter((entry) => !listed.includes(entry))
  if (missing.length > 0 || extra.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceSuiteHashMismatch,
      message: `Acceptance suite ${manifest.suiteId} v${manifest.version} files changed after authoring`,
      why: `missing: ${missing.join(', ') || '(none)'}; unexpected: ${extra.join(', ') || '(none)'}`,
      fix: 'Restore the authored suite version files unchanged, or author a new suite version as the verifier',
      preserved: 'nothing was changed: the suite was only read',
    })
  }
  for (const entry of manifest.files) {
    const filePath = resolve(filesRoot, ...entry.path.split('/'))
    if (!isPathInsideOrEqual(filePath, filesRoot)) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceSuiteInvalid,
        message: `Suite file ${entry.path} escapes its files folder`,
        why: `${filePath} resolves outside ${filesRoot}`,
        fix: 'Restore safe, contained suite file paths',
        preserved: 'nothing was changed: the suite was only read',
      })
    }
    if (!statSync(filePath).isFile()) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceSuiteHashMismatch,
        message: `Suite file ${entry.path} is not a regular file`,
        why: `${filePath} is not a file`,
        fix: 'Restore the authored suite version files unchanged',
        preserved: 'nothing was changed: the suite was only read',
      })
    }
    const actualHash = fileSha256(filePath)
    if (actualHash !== entry.sha256) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceSuiteHashMismatch,
        message: `Suite file ${entry.path} changed after authoring`,
        why: `recorded sha256 ${entry.sha256}, current ${actualHash}`,
        fix: 'Restore the authored suite version unchanged, or author a new suite version as the verifier',
        preserved: 'nothing was changed: the suite was only read',
      })
    }
  }
}

/** Load and integrity-check one suite version (latest when version is omitted). */
export function loadAcceptanceSuite(
  registryDir: string,
  suiteId: string,
  version?: number,
): LoadedAcceptanceSuite {
  const versions = listAcceptanceSuiteVersions(registryDir, suiteId)
  const selected = version ?? versions.at(-1)
  if (selected === undefined) throw suiteUnknown(suiteId, version)
  if (!versions.includes(selected)) throw suiteUnknown(suiteId, selected)
  const versionDir = suiteVersionDir(registryDir, suiteId, selected)
  const manifestPath = join(versionDir, SUITE_MANIFEST_FILE)
  const hashPath = join(versionDir, SUITE_MANIFEST_HASH_FILE)
  if (!existsSync(manifestPath) || !existsSync(hashPath)) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceSuiteHashMismatch,
      message: `Acceptance suite ${suiteId} v${selected} is incomplete`,
      why: `missing ${existsSync(manifestPath) ? SUITE_MANIFEST_HASH_FILE : SUITE_MANIFEST_FILE} under ${versionDir}`,
      fix: 'Restore the authored suite version, or author a new suite version as the verifier',
      preserved: 'nothing was changed: the suite was only read',
    })
  }
  const manifestDigest = readFileSync(hashPath, 'utf8').trim()
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw suiteInvalid('manifest JSON', error instanceof Error ? error.message : String(error))
  }
  const parsed = acceptanceSuiteManifestSchema.safeParse(raw)
  if (!parsed.success) {
    throw suiteInvalid(
      'manifest schema',
      parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    )
  }
  if (parsed.data.suiteId !== suiteId || parsed.data.version !== selected) {
    throw suiteInvalid(
      'manifest identity',
      `manifest names ${parsed.data.suiteId} v${parsed.data.version}, expected ${suiteId} v${selected}`,
    )
  }
  const loaded: LoadedAcceptanceSuite = {
    manifest: parsed.data,
    manifestDigest,
    versionDir,
    filesDir: join(versionDir, SUITE_FILES_FOLDER),
  }
  verifyAcceptanceSuiteIntegrity(loaded)
  return loaded
}

export interface AcceptanceSuiteFileInput {
  /** Path relative to the suite version's `files/` folder, forward slashes. */
  path: string
  content: string | Buffer
}

export interface AuthorAcceptanceSuiteInput {
  registryDir: string
  suiteId: string
  version?: number | undefined
  title?: string | undefined
  scope: AcceptanceSuiteScope
  cases: unknown
  files: readonly AcceptanceSuiteFileInput[]
  identity: string | ResolvedIdentity
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
}

function safeSuiteFilePaths(files: readonly AcceptanceSuiteFileInput[]): Map<string, FileHash> {
  const seen = new Set<string>()
  const hashes = new Map<string, FileHash>()
  for (const file of files) {
    const path = file.path.replace(/\\/g, '/')
    if (
      path === '' ||
      path.startsWith('/') ||
      /^[A-Za-z]:/.test(path) ||
      path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..') ||
      path === SUITE_MANIFEST_FILE ||
      path.startsWith(`${SUITE_FILES_FOLDER}/`)
    ) {
      throw suiteInvalid(
        'file path',
        `suite file path ${JSON.stringify(file.path)} must be relative to the suite files folder with no traversal`,
      )
    }
    if (seen.has(path)) throw suiteInvalid('file path', `suite file ${path} was given twice`)
    seen.add(path)
    hashes.set(path, {
      path,
      sha256: sha256Hex(
        typeof file.content === 'string' ? Buffer.from(file.content, 'utf8') : file.content,
      ),
    })
  }
  return hashes
}

function authorizeSuiteAuthor(input: {
  registryDir: string
  identity: string | ResolvedIdentity
  now?: (() => Date) | undefined
}): Authorization {
  return authorizeAction({
    registryDir: input.registryDir,
    identity: input.identity,
    action: 'acceptance.author',
    ...(input.now === undefined ? {} : { now: input.now() }),
  })
}

/**
 * Author one independent acceptance suite version as a verifier identity.
 * Existing versions are immutable (an implementation agent or even the
 * verifier cannot overwrite or delete them; author a higher version instead),
 * every file hash and the manifest digest are recorded, and implementation
 * agents are refused coded before anything is written.
 */
export function authorAcceptanceSuite(input: AuthorAcceptanceSuiteInput): LoadedAcceptanceSuite {
  assertSuiteId(input.suiteId)
  const authorization = authorizeSuiteAuthor(input)
  const at = (input.now ?? (() => new Date()))().toISOString()
  const existingVersions = listAcceptanceSuiteVersions(input.registryDir, input.suiteId)
  const maxVersion = existingVersions.at(-1) ?? 0
  if (input.version !== undefined) {
    if (!Number.isInteger(input.version) || input.version < 1) {
      throw suiteInvalid('version', `version must be a positive whole number, got ${input.version}`)
    }
    if (input.version <= maxVersion) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceSuiteImmutable,
        message: `Acceptance suite ${input.suiteId} v${input.version} already exists and is immutable`,
        why: `versions up to v${maxVersion} are recorded; an authored suite version is never overwritten or deleted`,
        fix: `Author a new version v${maxVersion + 1} as the verifier instead`,
        preserved: 'the existing suite version is unchanged',
      })
    }
  }
  const version = input.version ?? maxVersion + 1
  const fileHashes = safeSuiteFilePaths(input.files)
  const gateRecord = gateRecordFor(authorization, {
    at,
    decision: 'acceptance suite authored',
  })
  const manifest = acceptanceSuiteManifestSchema.safeParse({
    schemaVersion: 1,
    ...(authorization.validationOnly ? { validationOnly: true } : {}),
    suiteId: input.suiteId,
    version,
    title: input.title ?? `Acceptance suite ${input.suiteId}`,
    scope: input.scope,
    cases: input.cases,
    files: [...fileHashes.values()].sort((a, b) => a.path.localeCompare(b.path)),
    authoredBy: gateRecord,
    createdAt: at,
  })
  if (!manifest.success) {
    throw suiteInvalid(
      'manifest validation',
      manifest.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    )
  }
  const versionDir = suiteVersionDir(input.registryDir, input.suiteId, version)
  const filesDir = join(versionDir, SUITE_FILES_FOLDER)
  if (existsSync(versionDir) && readdirSync(versionDir).length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceSuiteImmutable,
      message: `Acceptance suite ${input.suiteId} v${version} already exists and is immutable`,
      why: `${versionDir} already holds authored files`,
      fix: `Author a new version v${maxVersion + 1} as the verifier instead`,
      preserved: 'the existing suite version is unchanged',
    })
  }
  for (const file of input.files) {
    const normalized = file.path.replace(/\\/g, '/')
    const target = resolve(filesDir, ...normalized.split('/'))
    if (!isPathInsideOrEqual(target, resolve(filesDir))) {
      throw suiteInvalid('file path', `suite file ${file.path} escapes the files folder`)
    }
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, file.content)
  }
  writeJsonAtomic(join(versionDir, SUITE_MANIFEST_FILE), asJson(manifest.data))
  const digest = suiteManifestDigest(manifest.data)
  writeFileSync(join(versionDir, SUITE_MANIFEST_HASH_FILE), `${digest}\n`, 'utf8')
  const eventLog = input.eventLog ?? new EventLog(join(input.registryDir, 'events.jsonl'))
  try {
    eventLog.append({
      kind: 'acceptance.suiteAuthored',
      subjectId: `${input.suiteId}@v${version}`,
      ...eventIdentityFields(authorization, {
        actor: authorization.identityId,
        decision: 'acceptance suite authored',
      }),
      time: at,
      after: asJson({
        suiteId: input.suiteId,
        version,
        manifestDigest: digest,
        scope: manifest.data.scope,
        cases: manifest.data.cases.map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          criterionRefs: entry.criterionRefs,
        })),
        files: manifest.data.files,
      }),
    })
  } catch {
    // The stored suite version is the record.
  }
  return loadAcceptanceSuite(input.registryDir, input.suiteId, version)
}

export interface AcceptanceSuiteSummary {
  suiteId: string
  version: number
  title: string
  scope: AcceptanceSuiteScope
  caseCount: number
  fileCount: number
  manifestDigest: string
  authoredBy: AcceptanceSuiteManifest['authoredBy']
  createdAt: string
  validationOnly?: boolean
}

/** Every authored suite version with its manifest summary, ordered by id and version. */
export function listAcceptanceSuites(registryDir: string): AcceptanceSuiteSummary[] {
  const root = suitesDir(registryDir)
  if (!existsSync(root)) return []
  const summaries: AcceptanceSuiteSummary[] = []
  for (const suiteId of readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()) {
    for (const version of listAcceptanceSuiteVersions(registryDir, suiteId)) {
      const loaded = loadAcceptanceSuite(registryDir, suiteId, version)
      summaries.push({
        suiteId,
        version,
        title: loaded.manifest.title,
        scope: loaded.manifest.scope,
        caseCount: loaded.manifest.cases.length,
        fileCount: loaded.manifest.files.length,
        manifestDigest: loaded.manifestDigest,
        authoredBy: loaded.manifest.authoredBy,
        createdAt: loaded.manifest.createdAt,
        ...(loaded.manifest.validationOnly === true ? { validationOnly: true } : {}),
      })
    }
  }
  return summaries
}

/** Latest suite version for one item; refuses ambiguity when --suite is omitted. */
export function findAcceptanceSuiteForItem(
  registryDir: string,
  itemId: string,
  suiteId?: string,
  version?: number,
): LoadedAcceptanceSuite {
  if (suiteId !== undefined) return loadAcceptanceSuite(registryDir, suiteId, version)
  const root = suitesDir(registryDir)
  if (!existsSync(root)) throw suiteUnknown('(any)', version)
  const covering: Array<{ suiteId: string; latest: number }> = []
  for (const candidate of readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()) {
    const versions = listAcceptanceSuiteVersions(registryDir, candidate)
    const latest = versions.at(-1)
    if (latest === undefined) continue
    const loaded = loadAcceptanceSuite(registryDir, candidate, latest)
    if (loaded.manifest.scope.items.some((entry) => entry.itemId === itemId)) {
      covering.push({ suiteId: candidate, latest })
    }
  }
  if (covering.length === 0) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceSuiteUnknown,
      message: `No acceptance suite covers item ${itemId}`,
      why: `registry/acceptance/suites has no suite whose scope includes ${itemId}`,
      fix: 'Author an acceptance suite as a verifier identity whose scope covers this item, then retry',
      preserved: 'nothing was changed: the acceptance suites were only read',
    })
  }
  if (covering.length > 1) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceSuiteUnknown,
      message: `Several acceptance suites cover item ${itemId}`,
      why: `suites ${covering.map((entry) => entry.suiteId).join(', ')} all include ${itemId}; name one with --suite`,
      fix: `Retry with --suite <id> naming one of ${covering.map((entry) => entry.suiteId).join(', ')}`,
      preserved: 'nothing was changed: the acceptance suites were only read',
    })
  }
  const selected = covering[0] as { suiteId: string; latest: number }
  return loadAcceptanceSuite(registryDir, selected.suiteId, version ?? selected.latest)
}

/**
 * Check on-disk suite integrity and manifest binding for a proof's embedded
 * independent acceptance evidence. Used by gate and read paths so a suite
 * edited or deleted after verification blocks Done by name.
 */
export function suiteOnDiskBlockers(
  registryDir: string,
  evidence: { suite: { suiteId: string; version: number; manifestDigest: string } },
): string[] {
  try {
    const loaded = loadAcceptanceSuite(registryDir, evidence.suite.suiteId, evidence.suite.version)
    if (loaded.manifestDigest !== evidence.suite.manifestDigest) {
      return [
        `acceptance suite ${evidence.suite.suiteId} v${evidence.suite.version} manifest digest no longer matches the independent acceptance evidence`,
      ]
    }
    return []
  } catch (error) {
    return [
      `acceptance suite ${evidence.suite.suiteId} v${evidence.suite.version} failed on-disk integrity verification: ${error instanceof Error ? error.message : String(error)}`,
    ]
  }
}
