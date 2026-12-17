import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  type ProofQualification,
  type ProofRecord,
  proofQualificationSchema,
  sha256HexSchema,
} from '../../shared/contracts.ts'
import { itemIdSchema } from '../../shared/ids.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { proofDigest } from '../proof/digest.ts'
import { writeJsonAtomic } from '../registry/write.ts'

export const PROOF_QUALIFICATIONS_FILE = 'proof-qualifications.json'

const proofQualificationEntrySchema = z.object({
  itemId: itemIdSchema,
  proofDigest: sha256HexSchema,
  policy: z.enum(['both-evidence-required', 'legacy-trusted-migration']),
  writtenBy: z.enum(['atlas', 'migration']),
  recordedAt: z.iso.datetime({ offset: true }),
})

const proofQualificationJournalSchema = z.object({
  schemaVersion: z.literal(1),
  entries: z.array(proofQualificationEntrySchema),
})
type ProofQualificationJournal = z.infer<typeof proofQualificationJournalSchema>

export function proofQualificationFilePath(registryDir: string): string {
  return join(registryDir, PROOF_QUALIFICATIONS_FILE)
}

function loadJournal(registryDir: string): ProofQualificationJournal {
  const path = proofQualificationFilePath(registryDir)
  if (!existsSync(path)) return { schemaVersion: 1, entries: [] }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.proofQualificationInvalid,
      message: 'The proof qualification record is not valid JSON',
      why: error instanceof Error ? error.message : String(error),
      fix: 'Restore registry/proof-qualifications.json or remove the invalid record; existing proofs remain readable',
      preserved: 'nothing was changed: the qualification record was only read',
    })
  }
  const parsed = proofQualificationJournalSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AtlasError({
      code: ATLAS_CODES.proofQualificationInvalid,
      message: 'The proof qualification record is invalid',
      why: parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
      fix: 'Restore registry/proof-qualifications.json or remove the invalid record; existing proofs remain readable',
      preserved: 'nothing was changed: the qualification record was only read',
    })
  }
  return parsed.data
}

/**
 * Append the immutable qualification record for a product-written proof.
 * Qualification binds the item id, proof digest and policy so a hand-written
 * item JSON cannot claim qualified provenance without a matching record.
 */
export function appendProofQualification(input: {
  registryDir: string
  itemId: string
  proof: ProofRecord
  now?: (() => Date) | undefined
}): void {
  const qualification: ProofQualification | undefined = input.proof.qualification
  if (qualification === undefined) return
  const digest = proofDigest(input.proof)
  const journal = loadJournal(input.registryDir)
  if (
    journal.entries.some(
      (entry) =>
        entry.itemId === input.itemId &&
        entry.proofDigest === digest &&
        entry.policy === qualification.policy &&
        entry.writtenBy === qualification.writtenBy,
    )
  ) {
    return
  }
  const entry = {
    itemId: input.itemId,
    proofDigest: digest,
    policy: qualification.policy,
    writtenBy: qualification.writtenBy,
    recordedAt: (input.now ?? (() => new Date()))().toISOString(),
  }
  writeJsonAtomic(proofQualificationFilePath(input.registryDir), {
    schemaVersion: 1,
    entries: [...journal.entries, entry],
  })
}

/**
 * Registry-aware qualification blockers: the proof must carry a well-formed
 * positive qualification marker and be bound to a matching qualification
 * journal record. Pure proofBlockers checks the marker; this check adds the
 * immutable product-written journal binding and on-disk suite integrity.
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
    const journal = loadJournal(registryDir)
    const digest = proofDigest(proof)
    const matched = journal.entries.some(
      (entry) =>
        entry.itemId === itemId &&
        entry.proofDigest === digest &&
        entry.policy === parsed.data.policy &&
        entry.writtenBy === parsed.data.writtenBy,
    )
    if (!matched) {
      blockers.push(
        'proof record is not bound to a product-written qualification record for this exact proof content',
      )
    }
  } catch (error) {
    blockers.push(
      error instanceof AtlasError
        ? `proof qualification record could not be read: ${error.message}`
        : 'proof qualification record could not be read',
    )
  }
  return blockers
}
