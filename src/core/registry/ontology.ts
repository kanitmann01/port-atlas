import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { gateRecordSchema } from '../../shared/contracts.ts'
import { gateRecordRefusalReason } from '../../shared/gate-authority.ts'
import { asJson } from '../../shared/json.ts'
import { ontologyRelationSchema, ontologyTermSchema } from '../../shared/proposal.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { writeJsonAtomic } from './write.ts'

/** The tracked registry file holding the one approved ontology. */
export const ONTOLOGY_FILE = 'ontology.json'

function uniqueNames(
  entries: readonly { name: string }[],
  label: string,
  path: string,
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>()
  entries.forEach((entry, index) => {
    if (seen.has(entry.name)) {
      ctx.addIssue({
        code: 'custom',
        message: `${label} ${entry.name} is defined twice`,
        path: [path, index, 'name'],
      })
    }
    seen.add(entry.name)
  })
}

/** The approved ontology: version, types and relations with definitions, who approved it and when. */
export const ontologySchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    version: z.number().int().positive(),
    types: z.array(ontologyTermSchema),
    relations: z.array(ontologyRelationSchema),
    approval: z.strictObject({
      by: z.string().min(1),
      at: z.iso.datetime({ offset: true }),
      gateRecord: gateRecordSchema.optional(),
    }),
  })
  .superRefine((ontology, ctx) => {
    uniqueNames(ontology.types, 'type', 'types', ctx)
    uniqueNames(ontology.relations, 'relation', 'relations', ctx)
  })
export type Ontology = z.infer<typeof ontologySchema>

/** Why an ontology approval does not qualify for production, or undefined when it does. */
export function ontologyApprovalBlocker(ontology: Ontology): string | undefined {
  return gateRecordRefusalReason(ontology.approval.gateRecord, 'ontology acceptance')
}

export function ontologyPath(registryDir: string): string {
  return join(registryDir, ONTOLOGY_FILE)
}

function ontologyError(path: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.ontologyInvalid,
    message: 'The approved ontology is not valid',
    why: `${path}: ${why}`,
    fix: 'Restore the file from git; Review is the only writer of the ontology',
    preserved: 'nothing was changed: the file is left as it is',
  })
}

/** The approved ontology, or null before the first approval. A malformed file is an error. */
export function readOntology(registryDir: string): Ontology | null {
  const path = ontologyPath(registryDir)
  if (!existsSync(path)) return null
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw ontologyError(path, error instanceof Error ? error.message : String(error))
  }
  const parsed = ontologySchema.safeParse(raw)
  if (!parsed.success) {
    throw ontologyError(
      path,
      parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    )
  }
  return parsed.data
}

/**
 * The one function that writes registry/ontology.json. It refuses to replace an
 * approved ontology, so no caller can lose the owner's approval, and no other
 * module reaches it (a test proves both).
 */
export function writeOntology(
  registryDir: string,
  ontology: Ontology,
  options: { replaceValidationOnly?: boolean } = {},
): string {
  const validated = ontologySchema.parse(ontology)
  const path = ontologyPath(registryDir)
  if (existsSync(path)) {
    const existing = readOntology(registryDir)
    const replaceable =
      options.replaceValidationOnly === true &&
      existing !== null &&
      ontologyApprovalBlocker(existing) !== undefined
    if (!replaceable) {
      throw new AtlasError({
        code: ATLAS_CODES.ontologyApproved,
        message: 'An ontology is already approved',
        why: `${ONTOLOGY_FILE} exists and is never overwritten`,
        fix: 'Change the ontology through Review instead of writing another one',
        preserved: `the approved ontology at ${path} is unchanged`,
      })
    }
  }
  writeJsonAtomic(path, asJson(validated))
  return path
}
