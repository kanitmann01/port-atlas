import { canonicalJson, type Json } from '../shared/json.ts'
import { KNOWN_NODE_KINDS, KNOWN_RELATIONS } from '../shared/vocab.ts'
import { ONTOLOGY_INSTRUCTION, ontologyAnswerJsonSchema } from './ontology.ts'
import type { PlannedSlice, SliceFile } from './planning.ts'
import type { RunnerBundle } from './runner.ts'

export type BundleTask = 'ontology'

export interface BundleInput {
  runId: string
  task: BundleTask
  slice: PlannedSlice
  /** Overrides the task's instruction (tests use this to keep bundles small). */
  instruction?: string | undefined
}

/** The JSON one slice's bundle carries. */
export interface BundlePayload {
  runId: string
  slice: string
  task: BundleTask
  instruction: string
  /** The floor vocabulary: a starting point the swarm may extend. */
  vocabulary: { kinds: string[]; relations: string[] }
  /** Bounded export excerpts, paths relative to the export root. */
  content: SliceFile[]
  /** JSON schema of the answer the task expects. */
  outputSchema: unknown
}

/** A file name for the bundle that is safe on every platform. */
export function bundleFileName(sliceKey: string): string {
  return `bundle-${sliceKey.replace(/[^A-Za-z0-9._-]+/g, '-')}.json`
}

/**
 * Serialize one slice's bundle: sorted keys, relative paths, no credentials
 * and no repository path. It is the only thing the CLI reads.
 */
export function buildBundle(input: BundleInput): RunnerBundle {
  const payload: BundlePayload = {
    runId: input.runId,
    slice: input.slice.key,
    task: input.task,
    instruction: input.instruction ?? ONTOLOGY_INSTRUCTION,
    vocabulary: { kinds: [...KNOWN_NODE_KINDS], relations: [...KNOWN_RELATIONS] },
    content: input.slice.files,
    outputSchema: ontologyAnswerJsonSchema(),
  }
  return {
    content: canonicalJson(payload as unknown as Json),
    fileName: bundleFileName(input.slice.key),
  }
}
