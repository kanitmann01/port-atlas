import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import type { StructuralExtractionResult } from '../extract/discovery/structural.ts'
import { type DiscoveryGroupingAnswer, discoveryGroupingAnswerSchema } from '../shared/discovery.ts'
import { canonicalJson, type Json } from '../shared/json.ts'
import type { OntologyPair } from './ontology.ts'
import { MAX_ATTEMPTS, retryAfterFailure } from './rules.ts'
import type { Runner, RunnerBundle } from './runner.ts'

/**
 * AI-assisted capability grouping (ticket #212, decision D36): one bounded
 * bundle of deterministic structural candidates asks a runner to name each
 * business capability, describe it in plain language, group structural
 * anchors under it and pick user-visible entry points from the structural
 * list. It reads only the bundle, edits nothing and runs no code; the runner
 * executes with the run folder as its working directory, never inside the
 * pinned source repository. The answer is untrusted and validated against
 * the shared grouping schema before use.
 */

export const DISCOVERY_GROUPING_FILE = 'bundle-discovery.json'

export function discoveryGroupingInstruction(pair: OntologyPair = {}): string {
  const source = pair.sourceName ?? 'the source repository'
  const target = pair.targetName ?? 'the target repository'
  return [
    'You are grouping business capabilities for Port Atlas, a tool that tracks the port of',
    `${source} to ${target}.`,
    'Read only the deterministic structural candidates in this bundle. Edit nothing,',
    'write no files, and run no code.',
    'Name each business capability in plain language, write a short plain-language',
    'description, and group the structural anchors under it. Copy anchor keys verbatim',
    'from structuralCandidates.anchors: never invent an anchor, and place each anchor',
    'in at most one capability unless the evidence truly overlaps (then say so in',
    'contradictions). Choose user-visible entryPoints only from the entryPoints lists',
    'in the bundle; never invent an entry point. Report conflicting or contradictory',
    'evidence in contradictions instead of silently resolving it.',
    'Give each capability an optional confidence from 0 to 1: confidence is triage',
    'colour only and confers no acceptance. Uncertainty you cannot resolve belongs in',
    'uncertainty. Answer with one JSON object matching the output schema and nothing',
    'else: no prose, no code fences.',
  ].join(' ')
}

/** The JSON schema of the expected grouping answer, sent in the bundle. */
export function discoveryGroupingJsonSchema(): unknown {
  return z.toJSONSchema(discoveryGroupingAnswerSchema)
}

export function buildDiscoveryGroupingBundle(input: {
  runId: string
  structural: StructuralExtractionResult
  pair?: OntologyPair | undefined
}): RunnerBundle {
  const payload = {
    runId: input.runId,
    task: 'discovery',
    instruction: discoveryGroupingInstruction(input.pair),
    structuralCandidates: input.structural.candidates.map((candidate) => ({
      anchor: candidate.anchor,
      name: candidate.name,
      description: candidate.description,
      entryPoints: candidate.entryPoints,
      confidence: candidate.confidence,
      evidence: candidate.evidence.map((entry) => entry.pointer),
      units: candidate.units.map((unit) => ({
        id: unit.id,
        role: unit.role,
        tier: unit.tier,
        file: unit.file,
        ...(unit.line === undefined ? {} : { line: unit.line }),
        symbols: unit.symbols,
        entryPoints: candidate.entryPoints,
      })),
    })),
    tierOutcomes: input.structural.tierOutcomes,
    outputSchema: discoveryGroupingJsonSchema(),
  }
  return {
    content: canonicalJson(payload as unknown as Json),
    fileName: DISCOVERY_GROUPING_FILE,
  }
}

export interface RunDiscoveryGroupingInput {
  runId: string
  structural: StructuralExtractionResult
  pair?: OntologyPair | undefined
  /** Fresh runner per attempt, so each CLI process has its own cancel. */
  createRunner: () => Runner
  /** Run folder; the runner working directory is this folder. */
  runFolder: string
  model?: string | undefined
  timeoutMs?: number | undefined
}

export interface DiscoveryGroupingResult {
  answer: DiscoveryGroupingAnswer
  attempts: number
  bundlePath: string
  transcriptPath: string
}

/**
 * Run the grouping bundle through one runner adapter inside the run folder.
 * The bundle and transcript are recorded there; a malformed answer is retried
 * once, then refused coded. Nothing is written outside the run folder.
 */
export async function runDiscoveryGrouping(
  input: RunDiscoveryGroupingInput,
): Promise<DiscoveryGroupingResult> {
  mkdirSync(input.runFolder, { recursive: true })
  const bundle = buildDiscoveryGroupingBundle({
    runId: input.runId,
    structural: input.structural,
    pair: input.pair,
  })
  const bundlePath = join(input.runFolder, bundle.fileName)
  writeFileSync(bundlePath, bundle.content, 'utf8')
  const transcriptPath = join(input.runFolder, 'discovery-transcript.txt')
  let transcript = ''
  let lastReason = 'no answer was produced'
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const runner = input.createRunner()
    let text = ''
    let failure: { code: string; message: string } | undefined
    try {
      for await (const event of runner.run(bundle, {
        cwd: input.runFolder,
        mode: 'read-only',
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      })) {
        if (event.type === 'message') text += event.text
        else if (event.type === 'result') text = event.text
        else if (event.type === 'error') {
          failure ??= { code: event.code ?? ATLAS_CODES.runFailed, message: event.message }
        }
      }
    } catch (error) {
      failure ??= {
        code: error instanceof AtlasError ? error.code : ATLAS_CODES.runFailed,
        message: error instanceof Error ? error.message : String(error),
      }
    }
    transcript += `\n--- attempt ${attempt} ---\n${text}\n`
    writeFileSync(transcriptPath, transcript, 'utf8')
    if (failure !== undefined) {
      lastReason = `${failure.code}: ${failure.message}`
      if (retryAfterFailure(attempt) === 'retry') continue
      break
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      lastReason = `the grouping answer is not JSON: ${error instanceof Error ? error.message : String(error)}`
      if (retryAfterFailure(attempt) === 'retry') continue
      break
    }
    const validated = discoveryGroupingAnswerSchema.safeParse(parsed)
    if (!validated.success) {
      lastReason = `the grouping answer does not match the schema: ${validated.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`
      if (retryAfterFailure(attempt) === 'retry') continue
      break
    }
    return {
      answer: validated.data,
      attempts: attempt,
      bundlePath,
      transcriptPath,
    }
  }
  throw new AtlasError({
    code: ATLAS_CODES.runnerOutputInvalid,
    message: 'The capability grouping answer was refused',
    why: lastReason,
    fix: 'Retry atlas discover with a runner that answers the grouping schema, or pass --no-ai for structural-only discovery',
    preserved: `nothing was changed: the bundle and transcript stayed in ${input.runFolder}, and no discovery record or source file was written`,
  })
}
