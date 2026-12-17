import { useCallback, useEffect, useState } from 'react'
import { ApiError as ApiErrorClass } from '../api/client.ts'
import type {
  ScopePlanDetailView,
  ScopePlanDraftInput,
  ScopePlanDriftView,
  ScopePlanPreview,
  ScopePlanRevision,
} from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'

type DisplayedPlan = ScopePlanPreview | ScopePlanRevision

interface UnitDraft {
  checked: boolean
  reason: string
}

function initialDraft(plan: DisplayedPlan): {
  units: Record<string, UnitDraft>
  points: string
  note: string
  order: string
  include: string
} {
  return {
    units: Object.fromEntries(
      plan.units.map((unit) => [unit.id, { checked: true, reason: '' } as UnitDraft]),
    ),
    points: plan.effort.points === null ? '' : String(plan.effort.points),
    note: plan.effort.pointsNote ?? '',
    order: plan.executionOrder.join(','),
    include: '',
  }
}

/**
 * Preview-first capability scope planning (ticket 213, decision D37):
 * previews a discovered capability's scope plan without picking files,
 * shows units, shared and transitive dependencies, execution order,
 * exclusions, existing target functionality, conflicts and measured effort,
 * lets the owner adjust exclusions and estimates, and exposes clear
 * approval and material-change blockers over the server's immutable
 * revisions. Tokens only; covers empty preview, loading, error, stale,
 * conflict and loaded states.
 */
export function ScopePlanPanel({
  api,
  capabilityId,
  graphVersion,
  stale = false,
  onCreated,
}: {
  api: ScreenProps['api']
  capabilityId: string
  graphVersion: number
  stale?: boolean
  onCreated?: () => void
}) {
  const available = typeof api.previewScopePlan === 'function'
  const [preview, setPreview] = useState<ScopePlanPreview | null>(null)
  const [detail, setDetail] = useState<ScopePlanDetailView | null>(null)
  const [drift, setDrift] = useState<ScopePlanDriftView | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<ApiErrorClass | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<ApiErrorClass | null>(null)
  const [approving, setApproving] = useState(false)
  const [approveError, setApproveError] = useState<ApiErrorClass | null>(null)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<ApiErrorClass | null>(null)
  const [unitDrafts, setUnitDrafts] = useState<Record<string, UnitDraft>>({})
  const [pointsInput, setPointsInput] = useState('')
  const [noteInput, setNoteInput] = useState('')
  const [orderInput, setOrderInput] = useState('')
  const [includeInput, setIncludeInput] = useState('')
  const [localError, setLocalError] = useState<string | null>(null)

  const resetDrafts = useCallback((plan: DisplayedPlan): void => {
    const initial = initialDraft(plan)
    setUnitDrafts(initial.units)
    setPointsInput(initial.points)
    setNoteInput(initial.note)
    setOrderInput(initial.order)
    setIncludeInput(initial.include)
  }, [])

  // A new capability or a graph rebuild clears any earlier preview.
  // biome-ignore lint/correctness/useExhaustiveDependencies: graphVersion and capabilityId intentionally clear stale previews.
  useEffect(() => {
    setPreview(null)
    setDetail(null)
    setDrift(null)
    setError(null)
    setSaveError(null)
    setApproveError(null)
    setCreateError(null)
    setLocalError(null)
  }, [capabilityId, graphVersion])

  const loadStored = useCallback(
    async (planId: string): Promise<void> => {
      try {
        const stored = await api.scopePlan(planId)
        setDetail(stored.plan)
        setDrift(stored.drift)
        if (stored.plan.latest !== null) resetDrafts(stored.plan.latest)
      } catch {
        // No stored revisions yet; the preview is still usable.
      }
    },
    [api, resetDrafts],
  )

  const previewPlan = useCallback(async (): Promise<void> => {
    if (stale) return
    setLoading(true)
    setError(null)
    setSaveError(null)
    setApproveError(null)
    setCreateError(null)
    setLocalError(null)
    try {
      const result = await api.previewScopePlan({ capabilityId })
      setPreview(result.preview)
      resetDrafts(result.preview)
      setDetail(null)
      setDrift(null)
      void loadStored(result.preview.planId)
    } catch (cause) {
      setError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
    } finally {
      setLoading(false)
    }
  }, [api, capabilityId, loadStored, resetDrafts, stale])

  const adjustmentsFromDrafts = (
    plan: DisplayedPlan,
  ): { input: Omit<ScopePlanDraftInput, 'capabilityId' | 'planId'> | null; message?: string } => {
    const exclusions: Array<{ unitId: string; reason: string }> = []
    for (const unit of plan.units) {
      const draft = unitDrafts[unit.id]
      if (draft === undefined || draft.checked) continue
      const reason = draft.reason.trim()
      if (reason === '') {
        return { input: null, message: `Give a reason for excluding ${unit.file}.` }
      }
      exclusions.push({ unitId: unit.id, reason })
    }
    let estimatePoints: number | undefined
    if (pointsInput.trim() !== '') {
      const parsed = Number(pointsInput)
      if (!Number.isInteger(parsed) || parsed < 0) {
        return { input: null, message: 'Estimate points must be a whole number of 0 or more.' }
      }
      estimatePoints = parsed
    }
    const excludedIds = new Set(exclusions.map((entry) => entry.unitId))
    const orderParts = orderInput
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value !== '' && !excludedIds.has(value))
    const expectedOrder = plan.executionOrder.filter((unitId) => !excludedIds.has(unitId))
    const orderChanged = orderParts.join('|') !== expectedOrder.join('|')
    const includeParts = includeInput
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value !== '')
    return {
      input: {
        ...(exclusions.length === 0 ? {} : { exclusions }),
        ...(includeParts.length === 0 ? {} : { includeUnitIds: includeParts }),
        ...(orderChanged ? { order: orderParts } : {}),
        ...(estimatePoints === undefined ? {} : { estimatePoints }),
        ...(noteInput.trim() === '' ? {} : { estimateNote: noteInput.trim() }),
      },
    }
  }

  const saveDraft = async (): Promise<void> => {
    const plan = preview ?? detail?.latest ?? null
    if (plan === null) return
    const { input, message } = adjustmentsFromDrafts(plan)
    if (input === null) {
      setLocalError(message ?? 'The draft adjustments are not valid.')
      return
    }
    setSaving(true)
    setSaveError(null)
    setLocalError(null)
    try {
      const result = await api.amendScopePlan({
        ...(detail?.latest === null || detail === null
          ? { capabilityId: preview?.derivedFrom.capabilityId ?? capabilityId }
          : { planId: detail.latest.planId }),
        ...input,
      })
      setDetail(result.plan)
      setDrift(result.drift)
      setPreview(null)
      if (result.plan.latest !== null) resetDrafts(result.plan.latest)
    } catch (cause) {
      setSaveError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
    } finally {
      setSaving(false)
    }
  }

  const approveRevision = async (): Promise<void> => {
    if (detail?.latest === null || detail === null) return
    setApproving(true)
    setApproveError(null)
    try {
      const result = await api.approveScopePlan(detail.planId, {
        revision: detail.latest.revision,
      })
      setDetail(result.plan)
      setDrift(result.drift)
    } catch (cause) {
      setApproveError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
    } finally {
      setApproving(false)
    }
  }

  const createScope = async (): Promise<void> => {
    if (detail?.latest === null || detail === null) return
    setCreating(true)
    setCreateError(null)
    try {
      const result = await api.createScopePlan(detail.planId, {
        revision: detail.latest.revision,
      })
      setDetail(result.plan)
      setDrift(result.drift)
      onCreated?.()
    } catch (cause) {
      setCreateError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
    } finally {
      setCreating(false)
    }
  }

  if (!available) return null
  const plan = preview ?? detail?.latest ?? null
  const blockers = detail?.status.blockers ?? []
  const canApprove =
    detail !== null &&
    detail.latest !== null &&
    detail.status.approvalState !== 'valid' &&
    !detail.status.created
  const canCreate =
    detail !== null &&
    detail.latest !== null &&
    detail.status.approvalState === 'valid' &&
    !detail.status.created &&
    blockers.length === 0

  return (
    <section
      aria-label="Scope plan planning"
      className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-body font-semibold text-text">Scope plan</h3>
        <span className="text-caption text-muted">
          Preview before approval; the owner approves the plan as a whole
        </span>
        <Button
          className="ml-auto"
          variant="default"
          pending={loading}
          disabled={stale}
          onClick={() => void previewPlan()}
        >
          {plan === null ? 'Preview scope plan' : 'Preview scope plan again'}
        </Button>
      </div>
      {stale ? (
        <p role="note" className="text-body-sm text-muted">
          Stale: run discovery again before previewing this scope plan.
        </p>
      ) : null}
      {error !== null ? (
        <ErrorPanel
          error={error}
          onRetry={() => void previewPlan()}
          retrying={loading}
          title="The scope plan preview did not load"
        />
      ) : loading ? (
        <Skeleton rows={3} label="Loading scope plan preview" />
      ) : plan === null ? (
        <p className="text-body-sm text-muted">
          No scope plan preview yet. Preview the scope plan for this discovered capability to see
          included units, shared and transitive dependencies, execution order, exclusions, existing
          target functionality, conflicts and measured effort without picking files by hand.
        </p>
      ) : (
        <>
          <p className="text-body-sm text-text-2">
            <span className="font-semibold">{plan.metadata.title}</span> |{' '}
            <span className="font-mono text-caption">{plan.planId}</span>{' '}
            {preview !== null
              ? `preview of revision ${plan.revision}`
              : `revision ${plan.revision} (${'amendment' in plan ? plan.amendment.classification : 'stored'})`}
          </p>
          <p className="text-caption break-words text-muted">
            {plan.units.length} units, {plan.effort.files} files, {plan.dependencyUnitIds.length}{' '}
            dependencies ({plan.sharedDependencyUnitIds.length} shared), {plan.exclusions.length}{' '}
            exclusions, {plan.effort.dependencyEdges} dependency edges, {plan.effort.executionWaves}{' '}
            execution wave
            {plan.effort.executionWaves === 1 ? '' : 's'}.
          </p>
          <p className="text-caption break-words text-muted">
            Execution order: {plan.executionOrder.join(' -> ')}
          </p>
          <p className="text-caption break-words text-muted">
            Shared dependencies: {plan.sharedDependencyUnitIds.join(', ') || '(none)'}
          </p>
          <p className="text-caption break-words text-muted">
            Transitive dependencies: {plan.transitiveDependencies.join(', ') || '(none)'}
          </p>
          {plan.units.length === 0 ? (
            <p className="text-body-sm text-muted">No units are in this scope.</p>
          ) : (
            <div>
              <h4 className="text-body-sm font-semibold text-text">Included units</h4>
              <ul aria-label="Scope plan units" className="flex list-none flex-col gap-1 p-0">
                {plan.units.map((unit) => {
                  const draft = unitDrafts[unit.id] ?? { checked: true, reason: '' }
                  return (
                    <li key={unit.id} className="flex flex-col gap-1">
                      <label className="flex items-center gap-2 text-body-sm text-text-2">
                        <input
                          type="checkbox"
                          checked={draft.checked}
                          aria-label={`Include ${unit.file}`}
                          onChange={(event) => {
                            const checked = event.target.checked
                            setUnitDrafts((current) => ({
                              ...current,
                              [unit.id]: {
                                ...(current[unit.id] ?? { reason: '' }),
                                checked,
                              },
                            }))
                          }}
                        />
                        <span className="font-mono text-caption break-all text-text">
                          {unit.file}
                        </span>
                        <span className="text-caption text-muted">
                          {unit.origin}
                          {unit.dependsOn.length === 0
                            ? ''
                            : `, depends on ${unit.dependsOn.join(', ')}`}
                          {unit.existingItemId === undefined
                            ? ''
                            : `, existing item ${unit.existingItemId}`}
                        </span>
                      </label>
                      {draft.checked ? null : (
                        <TextInput
                          label={`Exclusion reason for ${unit.file}`}
                          value={draft.reason}
                          onChange={(value) =>
                            setUnitDrafts((current) => ({
                              ...current,
                              [unit.id]: {
                                ...(current[unit.id] ?? { checked: false }),
                                checked: false,
                                reason: value,
                              },
                            }))
                          }
                        />
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
          {plan.exclusions.length === 0 ? null : (
            <div>
              <h4 className="text-body-sm font-semibold text-text">Exclusions</h4>
              <ul className="flex list-none flex-col gap-0.5 p-0">
                {plan.exclusions.map((exclusion) => (
                  <li
                    key={`${exclusion.ref}|${exclusion.source}`}
                    className="text-caption break-words text-muted"
                  >
                    {exclusion.ref}: {exclusion.reason} ({exclusion.source})
                  </li>
                ))}
              </ul>
            </div>
          )}
          {plan.existingTargetFunctionality.length === 0 ? null : (
            <div>
              <h4 className="text-body-sm font-semibold text-text">
                Existing target functionality
              </h4>
              <ul className="flex list-none flex-col gap-0.5 p-0">
                {plan.existingTargetFunctionality.map((entry) => (
                  <li
                    key={`${entry.unitId}|${entry.kind}|${entry.ref}`}
                    className="text-caption break-words text-text-2"
                  >
                    {entry.kind} {entry.ref}: {entry.summary}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {plan.conflicts.length === 0 ? null : (
            <div>
              <h4 className="text-body-sm font-semibold text-text">
                Conflicts and unresolved items
              </h4>
              <ul className="flex list-none flex-col gap-0.5 p-0">
                {plan.conflicts.map((conflict) => (
                  <li key={conflict.id} className="text-body-sm break-words text-bad">
                    {conflict.kind}: {conflict.summary}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <TextInput label="Estimate points" value={pointsInput} onChange={setPointsInput} />
            <TextInput label="Estimate note" value={noteInput} onChange={setNoteInput} />
            <TextInput label="Units to include" value={includeInput} onChange={setIncludeInput} />
            <TextInput label="Execution order" value={orderInput} onChange={setOrderInput} />
          </div>
          <p className="text-caption text-muted">
            Effort basis: {plan.effort.disclaimer} Measured units {plan.effort.units}, files{' '}
            {plan.effort.files}, shared {plan.effort.sharedDependencies}, existing target{' '}
            {plan.effort.existingTargetUnits}.
          </p>
          {localError === null ? null : (
            <p role="alert" className="text-body-sm text-bad">
              {localError}
            </p>
          )}
          {saveError === null ? null : (
            <p role="alert" className="text-body-sm text-bad">
              {saveError.message}
              {saveError.why === undefined ? '' : ` Why: ${saveError.why}`}
            </p>
          )}
          {approveError === null ? null : (
            <p role="alert" className="text-body-sm text-bad">
              {approveError.message}
              {approveError.why === undefined ? '' : ` Why: ${approveError.why}`}
            </p>
          )}
          {createError === null ? null : (
            <p role="alert" className="text-body-sm text-bad">
              {createError.message}
              {createError.why === undefined ? '' : ` Why: ${createError.why}`}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="default"
              pending={saving}
              disabled={stale}
              onClick={() => void saveDraft()}
            >
              Save draft revision
            </Button>
            <Button
              variant="primary"
              pending={approving}
              disabled={!canApprove || stale}
              onClick={() => void approveRevision()}
            >
              {detail?.latest === null || detail === null
                ? 'Approve revision'
                : `Approve revision ${detail.latest.revision}`}
            </Button>
            <Button
              variant="default"
              pending={creating}
              disabled={!canCreate || stale}
              onClick={() => void createScope()}
            >
              Create scope
            </Button>
          </div>
          {preview !== null && detail === null ? (
            <p role="note" className="text-body-sm text-muted">
              Preview only: approval is required before scope creation. Save a draft revision, then
              the owner approves it.
            </p>
          ) : null}
          {detail === null ? null : (
            <div className="flex flex-col gap-1">
              {detail.revisions.some(
                (revision) =>
                  revision.provenance.author.validationOnly === true ||
                  revision.provenance.author.identityKind === 'validation',
              ) ||
              detail.approvals.some((approval) => approval.validationOnly === true) ||
              detail.creations.some((creation) => creation.createdBy.validationOnly === true) ? (
                <p className="text-body-sm text-bad" data-validation-only="true">
                  Validation-only simulation scope plan: its revisions, approvals and created items
                  never qualify production scope, Done or owner authorization.
                </p>
              ) : null}
              <p className="text-body-sm text-text-2">
                Approval {detail.status.approvalState}
                {detail.status.approvedRevision === null
                  ? ''
                  : ` (revision ${detail.status.approvedRevision})`}
                ; created {detail.status.created ? 'yes' : 'no'}
                {detail.status.createdItemIds.length === 0
                  ? ''
                  : `: ${detail.status.createdItemIds.join(', ')}`}
              </p>
              {blockers.length === 0 ? null : (
                <div role="alert">
                  <h4 className="text-body-sm font-semibold text-text">Blockers</h4>
                  <ul className="flex list-none flex-col gap-0.5 p-0">
                    {blockers.map((blocker) => (
                      <li key={blocker} className="text-body-sm break-words text-bad">
                        {blocker}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {drift?.blocker === null || drift === null ? null : (
                <p role="note" className="text-caption text-muted">
                  Current state: {drift.blocker}
                </p>
              )}
              <div>
                <h4 className="text-body-sm font-semibold text-text">Revision history</h4>
                <ul
                  aria-label="Scope plan revision history"
                  className="flex list-none flex-col gap-0.5 p-0"
                >
                  {detail.revisions.map((revision) => (
                    <li key={revision.revision} className="text-caption break-words text-muted">
                      Revision {revision.revision} ({revision.amendment.classification}) by{' '}
                      {revision.provenance.author.identityId} (
                      {revision.provenance.author.identityKind}) at {revision.createdAt}, digest{' '}
                      {revision.materialFingerprint.slice(0, 12)}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  )
}
