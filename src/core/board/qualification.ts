import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  type PortItem,
  type ProofQualification,
  type ProofRecord,
  proofQualificationEntryIdSchema,
  proofQualificationSchema,
  sha256HexSchema,
} from '../../shared/contracts.ts'
import { itemIdSchema } from '../../shared/ids.ts'
import { asJson, canonicalJson } from '../../shared/json.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import { type Authorization, authorizeAction, type ResolvedIdentity } from '../identity/store.ts'
import { proofDigest } from '../proof/digest.ts'
import { requirePortItem, savePortItem } from '../registry/items.ts'
import { writeJsonAtomic } from '../registry/write.ts'

export const PROOF_QUALIFICATIONS_FILE = 'proof-qualifications.json'
export const PROOF_QUALIFICATION_KEY_FILE = '.proof-qualification.key'

const qualificationPayloadSchema = z.strictObject({
  entryId: proofQualificationEntryIdSchema,
  itemId: itemIdSchema,
  proofDigest: sha256HexSchema,
  policy: z.enum(['both-evidence-required', 'legacy-trusted-migration']),
  writtenBy: z.enum(['atlas', 'migration']),
  recordedAt: z.iso.datetime({ offset: true }),
  actor: z.string().min(1),
})
type QualificationPayload = z.infer<typeof qualificationPayloadSchema>

const proofQualificationEntrySchema = qualificationPayloadSchema.extend({
  signature: sha256HexSchema,
})
type ProofQualificationEntry = z.infer<typeof proofQualificationEntrySchema>

const proofQualificationJournalSchema = z.strictObject({
  schemaVersion: z.literal(2),
  entries: z.array(proofQualificationEntrySchema),
})
type ProofQualificationJournal = z.infer<typeof proofQualificationJournalSchema>

export function proofQualificationFilePath(registryDir: string): string {
  return join(registryDir, PROOF_QUALIFICATIONS_FILE)
}

function keyFilePath(registryDir: string): string {
  return join(registryDir, PROOF_QUALIFICATION_KEY_FILE)
}

function invalidQualification(message: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.proofQualificationInvalid,
    message,
    why,
    fix: 'Restore registry/proof-qualifications.json and its key, or re-qualify through an authorized product write or explicit migration',
    preserved: 'nothing was changed: the qualification record was only read',
  })
}

function readExistingKey(registryDir: string): string | null {
  const path = keyFilePath(registryDir)
  if (!existsSync(path)) return null
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw invalidQualification(
      'The proof qualification key is not a plain file',
      `${path} is a symlink or non-file; refusing to use it`,
    )
  }
  const key = readFileSync(path, 'utf8').trim()
  if (!/^[A-Za-z0-9_-]{43,}$/.test(key)) {
    throw invalidQualification(
      'The proof qualification key is not valid',
      `${path} does not carry a base64url workspace key`,
    )
  }
  return key
}

function ensureKey(registryDir: string): string {
  const existing = readExistingKey(registryDir)
  if (existing !== null) return existing
  mkdirSync(registryDir, { recursive: true })
  const key = randomBytes(32).toString('base64url')
  const path = keyFilePath(registryDir)
  try {
    const fd = openSync(path, 'wx', 0o600)
    try {
      writeSync(fd, key)
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const raced = readExistingKey(registryDir)
      if (raced !== null) return raced
    }
    throw invalidQualification(
      'The proof qualification key could not be created',
      error instanceof Error ? error.message : String(error),
    )
  }
  return key
}

function signPayload(payload: QualificationPayload, key: string): string {
  return createHmac('sha256', key)
    .update(canonicalJson(asJson(payload)), 'utf8')
    .digest('hex')
}

function signatureMatches(entry: ProofQualificationEntry, key: string): boolean {
  const { signature, ...payload } = entry
  const expected = Buffer.from(signPayload(payload, key), 'hex')
  const candidate = Buffer.from(signature, 'hex')
  return expected.length === candidate.length && timingSafeEqual(expected, candidate)
}

function parseJournal(raw: unknown): ProofQualificationJournal {
  const parsed = proofQualificationJournalSchema.safeParse(raw)
  if (!parsed.success) {
    throw invalidQualification(
      'The proof qualification record is invalid',
      parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    )
  }
  const seen = new Set<string>()
  for (const entry of parsed.data.entries) {
    if (seen.has(entry.entryId)) {
      throw invalidQualification(
        'The proof qualification record has duplicate entry ids',
        `entry ${entry.entryId} appears more than once`,
      )
    }
    seen.add(entry.entryId)
  }
  return parsed.data
}

function loadJournal(registryDir: string): ProofQualificationJournal {
  const path = proofQualificationFilePath(registryDir)
  if (!existsSync(path)) return { schemaVersion: 2, entries: [] }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw invalidQualification(
      'The proof qualification record is not valid JSON',
      error instanceof Error ? error.message : String(error),
    )
  }
  return parseJournal(raw)
}

function verifiedJournal(registryDir: string, key: string): ProofQualificationJournal {
  const journal = loadJournal(registryDir)
  for (const entry of journal.entries) {
    if (!signatureMatches(entry, key)) {
      throw invalidQualification(
        'The proof qualification record contains an unauthenticated entry',
        `entry ${entry.entryId} for ${entry.itemId} carries a signature that does not match this workspace`,
      )
    }
  }
  return journal
}

function newQualificationEntryId(): string {
  return `PQ-${randomBytes(12).toString('hex')}`
}

function sealQualification(input: {
  registryDir: string
  itemId: string
  proof: ProofRecord
  policy: 'both-evidence-required' | 'legacy-trusted-migration'
  writtenBy: 'atlas' | 'migration'
  actor: string
  now?: (() => Date) | undefined
}): ProofRecord {
  const key = ensureKey(input.registryDir)
  const journal = verifiedJournal(input.registryDir, key)
  const entryId = newQualificationEntryId()
  const marker: ProofQualification = proofQualificationSchema.parse({
    schemaVersion: 3,
    writtenBy: input.writtenBy,
    policy: input.policy,
    entryId,
  })
  const qualifiedProof: ProofRecord = { ...input.proof, qualification: marker }
  const payload: QualificationPayload = qualificationPayloadSchema.parse({
    entryId,
    itemId: input.itemId,
    proofDigest: proofDigest(qualifiedProof),
    policy: input.policy,
    writtenBy: input.writtenBy,
    recordedAt: (input.now ?? (() => new Date()))().toISOString(),
    actor: input.actor,
  })
  const entry: ProofQualificationEntry = proofQualificationEntrySchema.parse({
    ...payload,
    signature: signPayload(payload, key),
  })
  writeJsonAtomic(proofQualificationFilePath(input.registryDir), {
    schemaVersion: 2,
    entries: [...journal.entries, entry],
  })
  return qualifiedProof
}

/**
 * Seal a proof written by an authorized product write path (agent return,
 * machine prove or independent acceptance verification). The policy is fixed
 * by the operation, never read from the caller's proof payload, and the
 * journal entry is authenticated with the workspace key.
 */
export function qualifyProductProofWrite(input: {
  registryDir: string
  itemId: string
  proof: ProofRecord
  actor: string
  now?: (() => Date) | undefined
}): ProofRecord {
  return sealQualification({
    registryDir: input.registryDir,
    itemId: input.itemId,
    proof: input.proof,
    policy: 'both-evidence-required',
    writtenBy: 'atlas',
    actor: input.actor,
    ...(input.now === undefined ? {} : { now: input.now }),
  })
}

function sealLegacyMigrationProof(input: {
  registryDir: string
  itemId: string
  proof: ProofRecord
  actor: string
  now?: (() => Date) | undefined
}): ProofRecord {
  return sealQualification({
    registryDir: input.registryDir,
    itemId: input.itemId,
    proof: input.proof,
    policy: 'legacy-trusted-migration',
    writtenBy: 'migration',
    actor: input.actor,
    ...(input.now === undefined ? {} : { now: input.now }),
  })
}

export interface MigrateLegacyProofQualificationInput {
  registryDir: string
  itemId: string
  /** The actual owner identity, checked through D4 authority rules. */
  identity: string | ResolvedIdentity
  by: string
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
}

/**
 * Explicit owner-only migration for a historical proof that predates the
 * both-evidence qualification boundary. It records an audited event, seals
 * the legacy-trusted policy with the workspace key and writes both journal
 * and item atomically. A hand-written qualification field is never accepted
 * in place of this action.
 */
export function migrateLegacyProofQualification(
  input: MigrateLegacyProofQualificationInput,
): PortItem {
  const authorization: Authorization = authorizeAction({
    registryDir: input.registryDir,
    identity: input.identity,
    action: 'qualification.migrate',
    by: input.by,
    ...(input.now === undefined ? {} : { now: input.now() }),
  })
  if (authorization.identityKind !== 'owner' || authorization.validationOnly) {
    throw new AtlasError({
      code: ATLAS_CODES.identityOwnerRequired,
      message: `Legacy proof qualification for ${input.itemId} requires the owner identity`,
      why: 'only the human owner may qualify a historical proof under the legacy-trusted-migration policy',
      fix: 'Authenticate as the owner identity with its credential, then run atlas acceptance migrate-proof',
      preserved: 'nothing was changed: no qualification record was written',
    })
  }
  const item = requirePortItem(input.registryDir, input.itemId)
  const proof = item.proof
  if (proof === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.boardProofMissing,
      message: `Item ${input.itemId} has no proof record to migrate`,
      why: 'legacy qualification applies only to an already recorded historical proof',
      fix: 'Read the item back once a proof record exists, then migrate it',
      preserved: 'the item is unchanged',
    })
  }
  if (proofQualificationBlockers(input.registryDir, input.itemId, proof).length === 0) {
    return item
  }
  const qualified = sealLegacyMigrationProof({
    registryDir: input.registryDir,
    itemId: input.itemId,
    proof,
    actor: authorization.identityId,
    ...(input.now === undefined ? {} : { now: input.now }),
  })
  const saved = savePortItem(input.registryDir, { ...item, proof: qualified })
  const eventLog = input.eventLog ?? new EventLog(join(input.registryDir, 'events.jsonl'))
  const at = (input.now ?? (() => new Date()))().toISOString()
  eventLog.append({
    kind: 'proof.qualificationMigrated',
    subjectId: input.itemId,
    actor: input.by,
    identityId: authorization.identityId,
    identityKind: authorization.identityKind,
    decision: 'legacy proof qualification migrated',
    workspaceClassification: authorization.workspaceClassification,
    time: at,
    after: asJson({
      entryId: qualified.qualification?.entryId,
      proofDigest: proofDigest(qualified),
      policy: qualified.qualification?.policy,
      writtenBy: qualified.qualification?.writtenBy,
      actor: authorization.identityId,
    }),
  })
  return saved
}

/**
 * Registry-aware qualification blockers: the proof must carry a well-formed
 * qualification marker referencing an authenticated journal entry for this
 * item, exact proof digest and policy. Pure proofBlockers can only check the
 * marker shape; this check is the positive trust boundary.
 */
export function proofQualificationBlockers(
  registryDir: string,
  itemId: string,
  proof: ProofRecord,
): string[] {
  const blockers: string[] = []
  if (proof.qualification === undefined) {
    blockers.push('proof record has no product-written qualification and cannot qualify for Done')
    return blockers
  }
  const parsed = proofQualificationSchema.safeParse(proof.qualification)
  if (!parsed.success) {
    blockers.push('proof qualification marker is not valid')
    return blockers
  }
  try {
    const key = readExistingKey(registryDir)
    if (key === null) {
      blockers.push(
        'the workspace proof qualification key is missing so the qualification record cannot be authenticated',
      )
      return blockers
    }
    const journal = verifiedJournal(registryDir, key)
    const digest = proofDigest(proof)
    const matched = journal.entries.find((entry) => entry.entryId === parsed.data.entryId)
    if (matched === undefined) {
      blockers.push(
        'proof qualification marker does not reference a product-written qualification record',
      )
      return blockers
    }
    if (
      matched.itemId !== itemId ||
      matched.proofDigest !== digest ||
      matched.policy !== parsed.data.policy ||
      matched.writtenBy !== parsed.data.writtenBy
    ) {
      blockers.push(
        'proof record is not bound to a product-written qualification record for this exact proof content',
      )
    }
  } catch (error) {
    blockers.push(
      error instanceof AtlasError
        ? `proof qualification record could not be verified: ${error.message}`
        : 'proof qualification record could not be verified',
    )
  }
  return blockers
}
