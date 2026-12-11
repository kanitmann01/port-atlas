import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporaryPath } from '../core/registry/write.ts'
import { canonicalJson, type Json } from '../shared/json.ts'
import type { OntologyProposal } from './ontology.ts'
import { ontologyProposalSchema } from './ontology.ts'

/** Where a run's ontology proposals live: cache, never the tracked registry. */
export function proposalPath(cacheDir: string, runId: string, id: string): string {
  return join(cacheDir, 'proposals', 'ontology', runId, `${id}.json`)
}

/**
 * Validate, sort the keys and write one proposal file atomically (a temporary
 * file renamed into place). Returns the path. Issue #12 reads these files.
 */
export function writeProposal(cacheDir: string, runId: string, proposal: OntologyProposal): string {
  const validated = ontologyProposalSchema.parse(proposal)
  const path = proposalPath(cacheDir, runId, validated.id)
  mkdirSync(join(cacheDir, 'proposals', 'ontology', runId), { recursive: true })
  const temporary = temporaryPath(path)
  writeFileSync(temporary, `${canonicalJson(validated as Json)}\n`, 'utf8')
  renameSync(temporary, path)
  return path
}
