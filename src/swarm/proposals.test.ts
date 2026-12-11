import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ontologyProposalSchema } from './ontology.ts'
import { proposalPath, writeProposal } from './proposals.ts'

const PROPOSAL = ontologyProposalSchema.parse({
  schemaVersion: 1,
  id: 'P-001',
  kind: 'ontology',
  runId: 'run-1',
  slice: 'ontology:agent-desk:Area/(root)',
  types: [{ name: 'Screen', definition: 'A product surface' }],
  relations: [],
  rationale: '',
  merged: [],
  sourceEvidence: ['ontology:agent-desk:Area/(root)'],
  quotedExcerpts: [],
  decision: 'pending',
  createdAt: '2026-12-11T10:00:00.000Z',
})

describe('writing proposals', () => {
  it('writes one sorted-key JSON file per proposal under the cache, atomically', () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'atlas-cache-'))
    const path = writeProposal(cacheDir, 'run-1', PROPOSAL)
    expect(path).toBe(proposalPath(cacheDir, 'run-1', 'P-001'))
    expect(path).toBe(join(cacheDir, 'proposals', 'ontology', 'run-1', 'P-001.json'))

    const text = readFileSync(path, 'utf8')
    const parsed = JSON.parse(text) as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual([...Object.keys(parsed)].sort())
    expect(ontologyProposalSchema.parse(parsed)).toEqual(PROPOSAL)
    // The temporary file is renamed away, never left beside the proposal.
    expect(readdirSync(dirname(path))).toEqual(['P-001.json'])
  })
})
