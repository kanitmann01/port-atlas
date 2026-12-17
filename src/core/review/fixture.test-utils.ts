import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Json } from '../../shared/json.ts'
import type { ProposalDecision, ProposalKind } from '../../shared/proposal.ts'
import { EventLog } from '../events/log.ts'

/** A fixed clock, so every expected timestamp is a literal in the tests. */
export const REVIEW_TIME = '2026-12-11T12:00:00.000Z'

export interface ReviewWorkspace {
  root: string
  cacheDir: string
  registryDir: string
  eventLog: EventLog
}

/** A throwaway workspace: a proposal cache and a tracked registry, no repository. */
export function reviewWorkspace(): ReviewWorkspace {
  const root = mkdtempSync(join(tmpdir(), 'atlas-review-'))
  const cacheDir = join(root, '.atlas')
  const registryDir = join(root, 'registry')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(registryDir, { recursive: true })
  return {
    root,
    cacheDir,
    registryDir,
    eventLog: new EventLog(join(registryDir, 'events.jsonl')),
  }
}

export interface ProposalFixture {
  runId: string
  id: string
  kind: ProposalKind
  createdAt: string
  title?: string
  decision?: ProposalDecision
  decisionFields?: Record<string, Json>
  confidence?: number
  rationale?: string
  item?: string
  types?: Array<{ name: string; definition: string }>
  relations?: Array<{ name: string; definition: string }>
  quotedExcerpts?: string[]
  targetQuotedExcerpts?: string[]
  targetEvidence?: string[]
  validationOnly?: boolean
  content?: Json
  entries?: Array<{
    id: string
    tier: 'tier0' | 'tier1' | 'tier2' | 'tier3'
    currentBehaviour: string
    expectedBehaviour: string
    evidence: string[]
  }>
}

/**
 * Write one proposal file the way a run would, under
 * `proposals/<kind>/<run>/<id>.json`, and return its path.
 */
export function writeProposalFixture(cacheDir: string, fixture: ProposalFixture): string {
  const base = {
    schemaVersion: 1,
    id: fixture.id,
    runId: fixture.runId,
    sourceEvidence: [`${fixture.kind}:agent-desk:Area/(root)`, 'agent-desk:File/app.py'],
    rationale: fixture.rationale ?? 'The slice shows one window that draws its panels.',
    quotedExcerpts: fixture.quotedExcerpts ?? ['class App:\n    pass\n'],
    decision: fixture.decision ?? 'pending',
    createdAt: fixture.createdAt,
    ...(fixture.title === undefined ? {} : { title: fixture.title }),
    ...(fixture.item === undefined ? {} : { item: fixture.item }),
    ...(fixture.confidence === undefined ? {} : { confidence: fixture.confidence }),
    ...(fixture.validationOnly === true ? { validationOnly: true } : {}),
    ...(fixture.decisionFields ?? {}),
  }
  const record =
    fixture.kind === 'ontology'
      ? {
          ...base,
          kind: 'ontology',
          slice: 'ontology:agent-desk:Area/(root)',
          types: fixture.types ?? [{ name: 'Screen', definition: 'A product surface' }],
          relations: fixture.relations ?? [],
          // The swarm records what its merge dropped; this fixture merges nothing.
          merged: [],
        }
      : fixture.kind === 'criteria'
        ? {
            ...base,
            kind: 'criteria',
            item: fixture.item ?? 'F-001',
            title: fixture.title ?? 'Criteria draft for F-001',
            slice: 'criteria-draft:agent-desk:Item/F-001',
            entries: fixture.entries ?? [
              {
                id: 'criterion-1',
                tier: 'tier2',
                currentBehaviour: 'hello returns hi plus the name',
                expectedBehaviour: 'hello returns hi plus the name',
                evidence: ['src/app.py:1'],
              },
            ],
          }
        : {
            ...base,
            kind: fixture.kind,
            title: fixture.title ?? `${fixture.kind} proposal`,
            targetEvidence: fixture.targetEvidence ?? ['nexuus-bot:File/src/app.ts'],
            content: fixture.content ?? { summary: 'ports to the target' },
            ...(fixture.targetQuotedExcerpts === undefined
              ? {}
              : { targetQuotedExcerpts: fixture.targetQuotedExcerpts }),
          }
  const dir = join(cacheDir, 'proposals', fixture.kind, fixture.runId)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${fixture.id}.json`)
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  return path
}
