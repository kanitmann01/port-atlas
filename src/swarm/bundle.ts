import type { AutoLinkCandidate } from '../core/registry/linking.ts'
import type { JobSheet, TierPointer } from '../shared/contracts.ts'
import { canonicalJson, type Json } from '../shared/json.ts'
import type { ProofTier } from '../shared/vocab.ts'
import { type AdvisorScope, advisorTaskDefinition } from './advisor.ts'
import { criteriaDraftScopeOfSlice, criteriaDraftTaskDefinition } from './criteria-draft.ts'
import { mappingTaskDefinition } from './mapping.ts'
import { miningTaskDefinition } from './mining.ts'
import { type OntologyPair, ontologyTaskDefinition } from './ontology.ts'
import type { PlannedSlice, SliceFile, SliceNodeIndex } from './planning.ts'
import type { RunnerBundle } from './runner.ts'

export type BundleTask = 'ontology' | 'advisor' | 'mining' | 'mapping' | 'criteria-draft'

export interface BundleInput {
  runId: string
  task: BundleTask
  slice: PlannedSlice
  /** Overrides the task's instruction (tests use this to keep bundles small). */
  instruction?: string | undefined
  /** The settings-named pair the instruction names; generic when absent. */
  pair?: OntologyPair | undefined
  /** The item and module an advisor bundle is scoped to. */
  advisor?: AdvisorScope | undefined
}

/** The JSON one slice's bundle carries. */
export interface BundlePayload {
  runId: string
  slice: string
  task: BundleTask
  /** The item an advisor bundle is about; absent on ontology bundles. */
  item?: string
  /** The one module an advisor bundle may read; absent on ontology bundles. */
  module?: string
  /** The advisor pass kind; absent on ontology and pre-port bundles. */
  mode?: string
  /** Approved criteria text on a post-port bundle; absent otherwise. */
  criteria?: string[]
  /** The job sheet of the item a criteria-draft bundle is scoped to. */
  jobSheet?: JobSheet
  /** The item's tier pointers (tier maps) on a criteria-draft bundle. */
  tierPointers?: TierPointer[]
  /** Module areas of the cited source files on a criteria-draft bundle. */
  modules?: string[]
  instruction: string
  /** The floor vocabulary: a starting point the swarm may extend. */
  vocabulary: { kinds: string[]; relations: string[] }
  /** Bounded export excerpts, paths relative to the export root. */
  content: SliceFile[]
  /** The target side of a mapping bundle; absent on source-only tasks. */
  targetContent?: SliceFile[]
  /**
   * Real graph node ids present in the source files (ticket #143), bounded
   * with an omitted count. Mining and mapping bundles carry it so the runner
   * copies ids verbatim; absent on ontology and advisor bundles.
   */
  nodeIndex?: SliceNodeIndex
  /** The target side's node index on a mapping bundle; absent elsewhere. */
  targetNodeIndex?: SliceNodeIndex
  /**
   * Why the target side carries no nodes for this item (ticket #177),
   * present on a mapping bundle whose target index is empty, so the
   * runner records missing claims against a named absence instead of
   * inventing pointers the index does not contain.
   */
  targetEvidenceUnavailable?: string
  /**
   * Auto-linked target candidates the slice used (ticket #148): unconfirmed
   * deterministic counterpart candidates, navigation only, never proof.
   * Present on mapping bundles whose slice carries them.
   */
  autoLinkedCandidates?: AutoLinkCandidate[]
  /** Tiers extracted per side (ticket #148); absent tiers are unavailable, not missing. */
  tierAvailability?: { source: ProofTier[]; target?: ProofTier[] }
  /** JSON schema of the answer the task expects. */
  outputSchema: unknown
}

/** A file name for the bundle that is safe on every platform. */
export function bundleFileName(sliceKey: string): string {
  return `bundle-${sliceKey.replace(/[^A-Za-z0-9._-]+/g, '-')}.json`
}

/**
 * Serialize one slice's bundle: sorted keys, relative paths, no credentials
 * and no repository path. It is the only thing the CLI reads. An advisor
 * bundle names its item and the one module it may read, and carries only
 * that slice's files.
 */
export function buildBundle(input: BundleInput): RunnerBundle {
  const criteriaScope =
    input.task === 'criteria-draft' ? criteriaDraftScopeOfSlice(input.slice) : undefined
  const definition =
    input.task === 'advisor'
      ? advisorTaskDefinition(input.advisor ?? { itemId: '', module: input.slice.title })
      : input.task === 'mining'
        ? miningTaskDefinition(input.pair ?? {})
        : input.task === 'mapping'
          ? mappingTaskDefinition(input.pair ?? {})
          : input.task === 'criteria-draft'
            ? criteriaDraftTaskDefinition(criteriaScope ?? { itemId: '' }, input.pair ?? {})
            : ontologyTaskDefinition(input.pair ?? {})
  const payload: BundlePayload = {
    runId: input.runId,
    slice: input.slice.key,
    task: input.task,
    ...(input.task === 'advisor' && input.advisor !== undefined
      ? {
          item: input.advisor.itemId,
          module: input.advisor.module,
          ...(input.advisor.mode === undefined ? {} : { mode: input.advisor.mode }),
          ...(input.advisor.criteria === undefined
            ? {}
            : { criteria: [...input.advisor.criteria] }),
        }
      : {}),
    ...(criteriaScope === undefined
      ? {}
      : {
          item: criteriaScope.itemId,
          ...(criteriaScope.modules === undefined || criteriaScope.modules.length === 0
            ? {}
            : { modules: [...criteriaScope.modules], module: criteriaScope.modules.join(', ') }),
          ...(criteriaScope.jobSheet === undefined ? {} : { jobSheet: criteriaScope.jobSheet }),
          ...(criteriaScope.tierPointers === undefined
            ? {}
            : { tierPointers: criteriaScope.tierPointers.map((pointer) => ({ ...pointer })) }),
        }),
    instruction: input.instruction ?? definition.instruction,
    vocabulary: definition.vocabulary,
    content: input.slice.files,
    ...(input.slice.targetFiles === undefined ? {} : { targetContent: input.slice.targetFiles }),
    ...((input.task === 'mining' || input.task === 'mapping' || input.task === 'criteria-draft') &&
    input.slice.nodeIndex !== undefined
      ? { nodeIndex: input.slice.nodeIndex }
      : {}),
    ...(input.task === 'mapping' && input.slice.targetNodeIndex !== undefined
      ? { targetNodeIndex: input.slice.targetNodeIndex }
      : {}),
    ...(input.task === 'mapping' && input.slice.targetEvidenceUnavailable !== undefined
      ? { targetEvidenceUnavailable: input.slice.targetEvidenceUnavailable }
      : {}),
    ...(input.task === 'mapping' && input.slice.autoLinkedCandidates !== undefined
      ? { autoLinkedCandidates: input.slice.autoLinkedCandidates }
      : {}),
    ...((input.task === 'mapping' || input.task === 'criteria-draft') &&
    input.slice.tierAvailability !== undefined
      ? { tierAvailability: input.slice.tierAvailability }
      : {}),
    outputSchema: definition.outputSchema,
  }
  return {
    content: canonicalJson(payload as unknown as Json),
    fileName: bundleFileName(input.slice.key),
  }
}
