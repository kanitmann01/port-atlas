import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporaryPath } from '../core/registry/write.ts'
import { canonicalJson, type Json } from '../shared/json.ts'
import {
  type AdvisorProposal,
  advisorProposalSchema,
  type CriteriaProposal,
  criteriaProposalSchema,
  type GenericProposal,
  genericProposalSchema,
} from '../shared/proposal.ts'
import type { OntologyProposal } from './ontology.ts'
import { ontologyProposalSchema } from './ontology.ts'

/** Where a run's proposals of one kind live: cache, never the tracked registry. */
export function proposalPath(
  cacheDir: string,
  runId: string,
  id: string,
  kind: 'ontology' | 'advisor' | 'feature' | 'ports_to' | 'criteria' = 'ontology',
): string {
  return join(cacheDir, 'proposals', kind, runId, `${id}.json`)
}

function writeProposalFile<T>(path: string, value: T): string {
  mkdirSync(join(path, '..'), { recursive: true })
  const temporary = temporaryPath(path)
  writeFileSync(temporary, `${canonicalJson(value as Json)}\n`, 'utf8')
  renameSync(temporary, path)
  return path
}

/**
 * Validate, sort the keys and write one proposal file atomically (a temporary
 * file renamed into place). Returns the path. Issue #12 reads these files.
 */
export function writeProposal(cacheDir: string, runId: string, proposal: OntologyProposal): string {
  const validated = ontologyProposalSchema.parse(proposal)
  return writeProposalFile(proposalPath(cacheDir, runId, validated.id, 'ontology'), validated)
}

/**
 * Validate, sort the keys and write one advisor proposal file atomically,
 * under `proposals/advisor/<run id>/`, where the review queue reads it.
 */
/**
 * Validate, sort the keys and write one mined feature proposal atomically,
 * under `proposals/feature/<run id>/`, where the review queue reads it.
 */
export function writeMiningProposal(
  cacheDir: string,
  runId: string,
  proposal: GenericProposal,
): string {
  const validated = genericProposalSchema.parse(proposal)
  return writeProposalFile(proposalPath(cacheDir, runId, validated.id, 'feature'), validated)
}

/**
 * Validate, sort the keys and write one cross-mapping proposal atomically,
 * under `proposals/ports_to/<run id>/`, where the review queue reads it
 * (ticket #18).
 */
export function writeMappingProposal(
  cacheDir: string,
  runId: string,
  proposal: GenericProposal,
): string {
  const validated = genericProposalSchema.parse(proposal)
  return writeProposalFile(proposalPath(cacheDir, runId, validated.id, 'ports_to'), validated)
}

export function writeAdvisorProposal(
  cacheDir: string,
  runId: string,
  proposal: AdvisorProposal,
): string {
  const validated = advisorProposalSchema.parse(proposal)
  return writeProposalFile(proposalPath(cacheDir, runId, validated.id, 'advisor'), validated)
}

/**
 * Validate, sort the keys and write one criteria-draft proposal atomically,
 * under `proposals/criteria/<run id>/`, where the review queue reads it
 * (ticket #203).
 */
export function writeCriteriaDraftProposal(
  cacheDir: string,
  runId: string,
  proposal: CriteriaProposal,
): string {
  const validated = criteriaProposalSchema.parse(proposal)
  return writeProposalFile(proposalPath(cacheDir, runId, validated.id, 'criteria'), validated)
}
