import { useEffect, useState } from 'react'
import { type ApiClient, ApiError } from '../api/client.ts'
import {
  FEATURE_COVERAGE_LABELS,
  type FeatureRefView,
  type MigrationUnitCandidateView,
} from '../api/types.ts'
import { Button } from '../kit/Button.tsx'

/** The node kinds a migration unit can be derived from (ticket 147). */
const SELECTABLE_KINDS = new Set(['File', 'Symbol', 'Module'])

/** Whether a node kind carries the select-as-migration-unit action. */
export function isSelectableKind(kind: string): boolean {
  return SELECTABLE_KINDS.has(kind)
}

interface Refusal {
  code: string
  message: string
  why?: string | undefined
  fix?: string | undefined
  preserved?: string | undefined
}

function refusalOf(cause: unknown): Refusal {
  if (cause instanceof ApiError) {
    return {
      code: cause.code,
      message: cause.message,
      why: cause.why,
      fix: cause.fix,
      preserved: cause.preserved,
    }
  }
  return {
    code: 'CONSOLE_OFFLINE',
    message: 'The selection did not reach the server',
    fix: 'Check that atlas serve is still running, then retry',
  }
}

/**
 * The discovered features touching one node or its file (ticket 147):
 * each feature in words with its coverage word and counts, never colour
 * alone. A capped list names the exact total it was capped from.
 */
export function FeatureAnnotations({
  features,
  featuresTotal,
}: {
  features?: readonly FeatureRefView[] | undefined
  featuresTotal?: number | undefined
}) {
  if (features === undefined || features.length === 0) return null
  const hidden = featuresTotal === undefined ? 0 : Math.max(0, featuresTotal - features.length)
  return (
    <ul className="flex list-none flex-col gap-1 p-0" aria-label="Discovered features">
      {features.map((feature) => (
        <li key={feature.id} className="text-body-sm break-words text-text-2">
          <span className="font-mono text-caption text-muted">{feature.id}</span> {feature.title} (
          {feature.tier}), coverage {FEATURE_COVERAGE_LABELS[feature.coverage]} (
          {feature.coveredNodeCount} of {feature.sourceNodeCount} nodes covered)
        </li>
      ))}
      {hidden === 0 ? null : (
        <li className="text-body-sm text-muted">
          And {hidden} more discovered feature{hidden === 1 ? '' : 's'} touch this node or its file.
        </li>
      )}
    </ul>
  )
}

/**
 * Select this file as a migration unit (ticket 147): the Port Map owner
 * selection. One real button, keyboard reachable like Open item, posts the
 * node id to the items select route. A unit answers by opening its proof
 * detail; a candidates answer lists each file with its own select action
 * (resolved to that file's File node through the map search, then the same
 * select call); a refusal shows the coded anatomy inline, in words, and
 * writes nothing.
 */
export function SelectUnitAction({
  api,
  nodeId,
  nodeKind,
  featureId,
  onOpenProof,
  onRefreshCounts,
}: {
  api: ApiClient
  /** The node selection form; omit when selecting by feature instead. */
  nodeId?: string
  nodeKind?: string
  /** The discovered-feature selection form (ticket 155). */
  featureId?: string
  onOpenProof(itemId: string): void
  /** Re-read the rail counts after a successful selection. */
  onRefreshCounts?: (() => Promise<void> | void) | undefined
}) {
  const [pending, setPending] = useState(false)
  const [pendingUnitKey, setPendingUnitKey] = useState<string | null>(null)
  const [candidates, setCandidates] = useState<MigrationUnitCandidateView[] | null>(null)
  const [refusal, setRefusal] = useState<Refusal | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: only the node identity resets the outcome.
  useEffect(() => {
    setPending(false)
    setPendingUnitKey(null)
    setCandidates(null)
    setRefusal(null)
  }, [nodeId, featureId])

  if (featureId === undefined && (nodeId === undefined || !isSelectableKind(nodeKind ?? ''))) {
    return null
  }

  const applyResult = async (
    result: Awaited<ReturnType<ApiClient['selectUnit']>>,
  ): Promise<void> => {
    if (result.kind === 'unit') {
      try {
        await onRefreshCounts?.()
      } catch {
        // The shell keeps its last counts; the proof detail still opens.
      }
      onOpenProof(result.itemId)
      return
    }
    setCandidates(result.units)
  }

  const selectNode = async (): Promise<void> => {
    setPending(true)
    setRefusal(null)
    try {
      await applyResult(
        featureId === undefined
          ? await api.selectUnit([nodeId ?? ''])
          : await api.selectUnit([], [featureId]),
      )
    } catch (cause) {
      setCandidates(null)
      setRefusal(refusalOf(cause))
    } finally {
      setPending(false)
    }
  }

  const selectCandidate = async (candidate: MigrationUnitCandidateView): Promise<void> => {
    setPendingUnitKey(candidate.unitKey)
    setRefusal(null)
    try {
      const page = await api.map({
        repo: '',
        kind: 'File',
        tier: '',
        q: candidate.file,
        limit: 500,
        offset: 0,
      })
      const fileNode = page.nodes.find((node) => node.file === candidate.file) ?? page.nodes[0]
      if (fileNode === undefined) {
        setRefusal({
          code: 'SELECT_CANDIDATE_NOT_FOUND',
          message: `No File node for ${candidate.file} in the current build`,
          why: 'the candidate file has no File node to select',
          fix: 'Open the file on the Port Map and select it from there, then retry',
          preserved: 'nothing was changed: no item was written',
        })
        return
      }
      await applyResult(await api.selectUnit([fileNode.id]))
    } catch (cause) {
      setRefusal(refusalOf(cause))
    } finally {
      setPendingUnitKey(null)
    }
  }

  return (
    <span className="flex flex-col gap-2">
      <span>
        <Button onClick={() => void selectNode()} pending={pending}>
          {featureId === undefined
            ? 'Select this file as migration unit'
            : 'Select this feature as migration unit'}
        </Button>
      </span>
      {candidates === null ? null : (
        <section aria-label="Candidate migration units" className="flex flex-col gap-1">
          <p className="text-body-sm break-words text-text-2">
            This selection spans several files, so nothing was written yet. Select one file to
            create its migration unit.
          </p>
          <ul className="flex list-none flex-col gap-1 p-0">
            {candidates.map((candidate) => (
              <li key={candidate.unitKey} className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-caption break-all text-text-2">
                  {candidate.file}
                </span>
                <span className="text-body-sm text-muted">
                  {candidate.nodeCount} node{candidate.nodeCount === 1 ? '' : 's'}
                </span>
                <Button
                  variant="link"
                  aria-label={`Select file ${candidate.file} as migration unit`}
                  onClick={() => void selectCandidate(candidate)}
                  pending={pendingUnitKey === candidate.unitKey}
                >
                  Select this file as migration unit
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {refusal === null ? null : (
        <section
          aria-label="Selection refused"
          className="flex flex-col gap-1 rounded-card border border-bad px-3 py-2"
        >
          <h3 className="text-body-sm font-semibold text-text">Refused: {refusal.message}</h3>
          {refusal.why === undefined ? null : (
            <p className="text-body-sm break-words text-text-2">Why: {refusal.why}</p>
          )}
          {refusal.fix === undefined ? null : (
            <p className="text-body-sm break-words text-muted">What to do: {refusal.fix}</p>
          )}
          {refusal.preserved === undefined ? null : (
            <p className="text-body-sm break-words text-muted">Preserved: {refusal.preserved}</p>
          )}
          <p className="font-mono text-caption text-text">{refusal.code}</p>
        </section>
      )}
    </span>
  )
}
