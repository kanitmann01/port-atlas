import { useCallback, useEffect, useState } from 'react'
import { ApiError as ApiErrorClass } from '../api/client.ts'
import type {
  CapabilitySelection,
  DiscoveryCapability,
  DiscoveryRecord,
  DiscoveryTierStatus,
  DiscoveryView,
} from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { ScopePlanPanel } from './ScopePlanPanel.tsx'

const TIER_OUTCOME_LABELS: Record<DiscoveryTierStatus['outcome'], string> = {
  discovered: 'Discovered',
  'genuinely-not-applicable': 'Genuinely not applicable',
  'extraction-unavailable': 'Extraction unavailable',
}

const METHOD_LABELS: Record<DiscoveryRecord['method'], string> = {
  structural: 'Structural extraction',
  hybrid: 'Hybrid: structural extraction plus AI-assisted grouping',
}

function tierLabel(tier: DiscoveryTierStatus['tier']): string {
  return tier === 'tier0' ? 'Tier 0 capability' : 'Tier 1 component'
}

/**
 * Discovered capabilities panel on the Port map (ticket 212): reads the
 * tracked discovery record, runs deterministic structural discovery on the
 * pinned source export and previews a capability selection without manual
 * file picking. It shows provenance, confidence, uncertainty, unresolved
 * dependencies and contradictions honestly, and covers loading, error,
 * first-run (no record), no-results, stale and loaded states with tokens only.
 */
export function DiscoveredCapabilities({
  api,
  graphVersion,
  sourceRepo,
  pinnedCommit,
}: {
  api: ScreenProps['api']
  graphVersion: number
  sourceRepo: string
  pinnedCommit: string | null
}) {
  const [view, setView] = useState<DiscoveryView | null>(null)
  const [error, setError] = useState<ApiErrorClass | null>(null)
  const [loading, setLoading] = useState(false)
  const [running, setRunning] = useState(false)
  const [runError, setRunError] = useState<ApiErrorClass | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selection, setSelection] = useState<CapabilitySelection | null>(null)
  const [selectingId, setSelectingId] = useState<string | null>(null)
  const [selectError, setSelectError] = useState<ApiErrorClass | null>(null)

  const available = typeof api.discovery === 'function'

  const load = useCallback(async (): Promise<void> => {
    if (!available) return
    setLoading(true)
    try {
      setView(await api.discovery())
      setError(null)
    } catch (cause) {
      setError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
    } finally {
      setLoading(false)
    }
  }, [api, available])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a finished job or discovery run bumps graphVersion to refetch.
  useEffect(() => {
    void load()
  }, [load, graphVersion])

  const latest = view?.latest ?? null
  const latestRunId = latest?.runId ?? null
  const stale =
    latest !== null &&
    pinnedCommit !== null &&
    latest.sourceCommit !== pinnedCommit &&
    latest.sourceCommit !== ''

  // A refetched record or stale record never keeps an old selection preview.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a graphVersion bump clears the preview.
  useEffect(() => {
    setSelection(null)
    setSelectError(null)
  }, [graphVersion])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a stale record or a new record id clears the preview.
  useEffect(() => {
    if (stale) {
      setSelection(null)
      setSelectError(null)
    }
  }, [stale, latestRunId])

  if (!available) return null

  const runDiscovery = async (): Promise<void> => {
    setRunning(true)
    setRunError(null)
    try {
      await api.runDiscovery()
      setSelection(null)
      setSelectError(null)
      await load()
    } catch (cause) {
      setRunError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
    } finally {
      setRunning(false)
    }
  }

  const selectCapability = async (capabilityId: string): Promise<void> => {
    setSelectingId(capabilityId)
    setSelectError(null)
    try {
      setSelection(await api.selectCapability(capabilityId))
    } catch (cause) {
      setSelectError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
    } finally {
      setSelectingId(null)
    }
  }

  if (error !== null && view === null) {
    return (
      <section aria-label="Discovered capabilities" className="mb-3">
        <ErrorPanel
          error={error}
          onRetry={() => void load()}
          retrying={loading}
          title="The discovered capabilities did not load"
        />
      </section>
    )
  }
  if (view === null) {
    return (
      <section aria-label="Discovered capabilities" className="mb-3">
        <Skeleton rows={3} label="Loading discovered capabilities" />
      </section>
    )
  }
  const capabilities = latest?.capabilities ?? []
  const selected =
    capabilities.find((capability) => capability.id === selectedId) ?? capabilities[0] ?? null

  return (
    <section
      aria-label="Discovered capabilities"
      className="mb-3 flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
    >
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-body font-semibold text-text">Discovered capabilities</h2>
        <span className="text-caption text-muted">
          Structural discovery here; AI-assisted grouping runs through atlas discover
        </span>
        <Button
          className="ml-auto"
          variant="default"
          pending={running}
          onClick={() => void runDiscovery()}
        >
          {latest === null ? 'Run discovery' : 'Run discovery again'}
        </Button>
      </div>
      {runError === null ? null : (
        <p role="alert" className="text-body-sm text-bad">
          {runError.message}
          {runError.why === undefined ? '' : ` Why: ${runError.why}`}
        </p>
      )}
      {latest === null ? (
        <p className="text-body-sm text-muted">
          No capability discovery record yet. Run discovery to read the pinned source export
          structurally and propose selectable capabilities without picking files by hand. The
          command line run with a runner adds AI-assisted naming and grouping.
        </p>
      ) : (
        <>
          <p className="text-body-sm text-text-2">
            {METHOD_LABELS[latest.method]} over {latest.sourceRepo}@
            {latest.sourceCommit.slice(0, 7)}, record {latest.runId}, {view.records.length} stored
            record{view.records.length === 1 ? '' : 's'}.
            {latest.validationOnly === true
              ? ' Validation-only simulation record: production views ignore it.'
              : ''}
          </p>
          {stale ? (
            <p role="note" className="text-body-sm text-muted">
              Stale: this discovery record was made from pinned commit{' '}
              {latest.sourceCommit.slice(0, 7)}, but the current build pins{' '}
              {pinnedCommit.slice(0, 7)}. Run discovery again to refresh it.
            </p>
          ) : null}
          <ul aria-label="Discovery tier outcomes" className="flex list-none flex-wrap gap-2 p-0">
            {latest.tierOutcomes.map((tier) => (
              <li
                key={tier.tier}
                className="rounded-control border border-rule-strong px-2 py-1 text-caption text-text-2"
              >
                <span className="font-semibold text-text">{tierLabel(tier.tier)}:</span>{' '}
                {TIER_OUTCOME_LABELS[tier.outcome]}
                {tier.rationale === undefined ? '' : ` (${tier.rationale})`}
              </li>
            ))}
          </ul>
          {(latest.extractionGaps ?? []).length === 0 ? null : (
            <div>
              <h3 className="text-body-sm font-semibold text-text">Extraction gaps</h3>
              <ul className="flex list-none flex-col gap-0.5 p-0">
                {(latest.extractionGaps ?? []).map((gap) => (
                  <li key={gap.ref} className="text-body-sm break-words text-text-2">
                    {gap.ref}: {gap.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {(latest.contradictions ?? []).length === 0 ? null : (
            <div>
              <h3 className="text-body-sm font-semibold text-text">
                Record contradictions (unresolved)
              </h3>
              <ul className="flex list-none flex-col gap-0.5 p-0">
                {(latest.contradictions ?? []).map((contradiction) => (
                  <li key={contradiction.id} className="text-body-sm break-words text-text-2">
                    {contradiction.summary}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {capabilities.length === 0 ? (
            <p className="text-body-sm text-muted">
              No capabilities were proposed for this source. The tier outcomes above say whether the
              tiers are genuinely not applicable or extraction is unavailable; no tier is
              fabricated.
            </p>
          ) : (
            <div className="flex flex-col gap-3 min-[1400px]:flex-row">
              <ul
                aria-label="Discovered capability list"
                className="flex min-w-0 flex-1 list-none flex-col gap-1 p-0"
              >
                {capabilities.map((capability) => (
                  <li
                    key={capability.id}
                    className={`rounded-control border px-2 py-1.5 ${
                      selected?.id === capability.id
                        ? 'border-rule-strong bg-surface-2'
                        : 'border-rule'
                    }`}
                  >
                    <Button
                      variant="link"
                      aria-label={`Show discovered capability ${capability.name}`}
                      onClick={() => {
                        setSelectedId(capability.id)
                        setSelection(null)
                        setSelectError(null)
                      }}
                    >
                      {capability.name}
                    </Button>
                    <p className="text-caption break-words text-muted">
                      {capability.id}, confidence {capability.confidence}, {capability.units.length}{' '}
                      unit{capability.units.length === 1 ? '' : 's'}, entry points{' '}
                      {capability.entryPoints.length}, unresolved dependencies{' '}
                      {capability.unresolvedDependencies.length}, contradictions{' '}
                      {capability.contradictions.length}
                    </p>
                  </li>
                ))}
              </ul>
              {selected === null ? null : (
                <CapabilityDetail
                  capability={selected}
                  sourceRepo={sourceRepo}
                  stale={stale}
                  selecting={selectingId === selected.id}
                  onSelect={() => void selectCapability(selected.id)}
                />
              )}
            </div>
          )}
          {selectError === null ? null : (
            <p role="alert" className="text-body-sm text-bad">
              {selectError.message}
              {selectError.why === undefined ? '' : ` Why: ${selectError.why}`}
            </p>
          )}
          {selection === null ? null : (
            <>
              <SelectionPreview selection={selection} />
              <ScopePlanPanel
                api={api}
                capabilityId={selection.capabilityId}
                graphVersion={graphVersion}
                stale={stale}
              />
            </>
          )}
        </>
      )}
    </section>
  )
}

function CapabilityDetail({
  capability,
  sourceRepo,
  stale,
  selecting,
  onSelect,
}: {
  capability: DiscoveryCapability
  sourceRepo: string
  stale: boolean
  selecting: boolean
  onSelect(): void
}) {
  void sourceRepo
  return (
    <section
      aria-label={`Discovered capability detail for ${capability.name}`}
      className="flex w-full flex-none flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3 min-[1400px]:w-96"
    >
      <h3 className="text-body font-semibold text-text">{capability.name}</h3>
      <p className="font-mono text-caption break-all text-muted">{capability.id}</p>
      <p className="text-body-sm break-words text-text-2">{capability.description}</p>
      <p className="text-caption text-muted">
        Provenance: {capability.provenance.methods.join(' + ')}; structural anchors{' '}
        {capability.provenance.structuralKeys.join(', ')}. Confidence {capability.confidence}.
      </p>
      {capability.entryPoints.length === 0 ? null : (
        <div>
          <h4 className="text-body-sm font-semibold text-text">Entry points</h4>
          <ul className="flex list-none flex-col gap-0.5 p-0">
            {capability.entryPoints.map((entryPoint) => (
              <li key={entryPoint} className="font-mono text-caption break-all text-text-2">
                {entryPoint}
              </li>
            ))}
          </ul>
        </div>
      )}
      {capability.uncertainty.length === 0 ? null : (
        <div>
          <h4 className="text-body-sm font-semibold text-text">Uncertainty</h4>
          <ul className="flex list-none flex-col gap-0.5 p-0">
            {capability.uncertainty.map((note) => (
              <li key={note} className="text-body-sm break-words text-text-2">
                {note}
              </li>
            ))}
          </ul>
        </div>
      )}
      {capability.unresolvedDependencies.length === 0 ? null : (
        <div>
          <h4 className="text-body-sm font-semibold text-text">Unresolved dependencies</h4>
          <ul className="flex list-none flex-col gap-0.5 p-0">
            {capability.unresolvedDependencies.map((dependency) => (
              <li
                key={`${dependency.ref}|${dependency.kind}`}
                className="text-body-sm break-words text-text-2"
              >
                {dependency.kind} {dependency.ref}: {dependency.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {capability.contradictions.length === 0 ? null : (
        <div>
          <h4 className="text-body-sm font-semibold text-text">Contradictions (unresolved)</h4>
          <ul className="flex list-none flex-col gap-0.5 p-0">
            {capability.contradictions.map((contradiction) => (
              <li key={contradiction.id} className="text-body-sm break-words text-text-2">
                {contradiction.summary}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <h4 className="text-body-sm font-semibold text-text">Proposed units</h4>
        <ul className="flex list-none flex-col gap-1 p-0">
          {capability.units.map((unit) => (
            <li key={unit.id} className="text-body-sm break-words text-text-2">
              <span className="font-mono text-caption text-text">{unit.file}</span> ({unit.role},{' '}
              {unit.tier}, confidence {unit.confidence})
              {unit.dependsOn.length === 0 ? '' : ` depends on ${unit.dependsOn.join(', ')}`}
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h4 className="text-body-sm font-semibold text-text">Evidence</h4>
        <ul className="flex list-none flex-col gap-0.5 p-0">
          {capability.provenance.evidence.slice(0, 20).map((evidence) => (
            <li
              key={`${evidence.pointer}|${evidence.kind}|${evidence.nodeId ?? ''}`}
              className="font-mono text-caption break-all text-text-2"
            >
              {evidence.pointer}
              {evidence.symbol === undefined ? '' : ` (${evidence.symbol})`}
              {evidence.nodeId === undefined ? '' : ` [${evidence.nodeId}]`}
            </li>
          ))}
        </ul>
      </div>
      <div>
        <Button variant="primary" pending={selecting} disabled={stale} onClick={onSelect}>
          Select capability
        </Button>
        {stale ? (
          <p className="pt-1 text-caption text-muted">
            Run discovery again before selecting this stale record; selection is refused until the
            record matches the current pinned build.
          </p>
        ) : null}
      </div>
    </section>
  )
}

function conformanceBlockedText(selection: CapabilitySelection): string {
  if (!selection.blocksCompleteConformance) return 'not blocked'
  const blockers = selection.conformanceBlockers ?? []
  const unavailable = blockers.some((blocker) => blocker.includes('is extraction-unavailable'))
  const gaps = blockers.some((blocker) => blocker.startsWith('extraction gap'))
  if (unavailable && gaps) return 'blocked by extraction-unavailable and extraction gaps'
  if (gaps) return 'blocked by extraction gaps'
  if (unavailable) return 'blocked by extraction-unavailable'
  return 'blocked by extraction gaps'
}

function SelectionPreview({ selection }: { selection: CapabilitySelection }) {
  return (
    <section
      aria-label={`Capability selection for ${selection.capabilityName}`}
      className="flex flex-col gap-1 rounded-card border border-rule-strong bg-surface-2 px-3 py-2"
    >
      <h3 className="text-body font-semibold text-text">
        Selection for {selection.capabilityName}
      </h3>
      <p className="font-mono text-caption break-all text-muted">
        {selection.capabilityId} from record {selection.runId} ({selection.method}) at{' '}
        {selection.sourceRepo}@{selection.sourceCommit.slice(0, 7)}, digest{' '}
        {selection.inputDigest.slice(0, 12)}
      </p>
      <p className="text-body-sm text-text-2">
        Scope {selection.blocksCompleteScope ? 'blocked' : 'complete'}; complete conformance{' '}
        {conformanceBlockedText(selection)}. {selection.units.length} required units,{' '}
        {selection.requiredFiles.length} files, {selection.sharedDependencies.length} shared
        dependencies, {selection.exclusions.length} exclusions.
      </p>
      <p className="text-caption break-words text-muted">
        Required files: {selection.requiredFiles.join(', ')}
      </p>
      {selection.directDependencies.length === 0 ? null : (
        <p className="text-caption break-words text-muted">
          Direct dependencies: {selection.directDependencies.join(', ')}
        </p>
      )}
      {selection.transitiveDependencies.length === 0 ? null : (
        <p className="text-caption break-words text-muted">
          Transitive dependencies: {selection.transitiveDependencies.join(', ')}
        </p>
      )}
      {selection.sharedDependencies.length === 0 ? null : (
        <p className="text-caption break-words text-muted">
          Shared dependencies: {selection.sharedDependencies.join(', ')}
        </p>
      )}
      {selection.blockers.length === 0 ? null : (
        <div>
          <h4 className="text-body-sm font-semibold text-text">Blockers</h4>
          <ul className="flex list-none flex-col gap-0.5 p-0">
            {selection.blockers.map((blocker) => (
              <li key={blocker} className="text-body-sm break-words text-text-2">
                {blocker}
              </li>
            ))}
          </ul>
        </div>
      )}
      {selection.exclusions.length === 0 ? null : (
        <div>
          <h4 className="text-body-sm font-semibold text-text">Exclusions</h4>
          <ul className="flex list-none flex-col gap-0.5 p-0">
            {selection.exclusions.map((exclusion) => (
              <li
                key={`${exclusion.ref}|${exclusion.reason}`}
                className="text-caption break-words text-muted"
              >
                {exclusion.ref}: {exclusion.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
