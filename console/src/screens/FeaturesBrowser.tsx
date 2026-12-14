import { useCallback, useEffect, useState } from 'react'
import { ApiError as ApiErrorClass } from '../api/client.ts'
import { type DiscoveredFeatureView, FEATURE_COVERAGE_LABELS } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { NoResultsEmptyState } from '../kit/NoResultsEmptyState.tsx'
import { Select } from '../kit/Select.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import { exactCount } from '../shell/counts.ts'
import { SelectUnitAction } from '../shell/SelectUnitAction.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'

type CoverageFilter = 'all' | DiscoveredFeatureView['coverage']

/**
 * The discovered-features destination (ticket 155): every mined entry
 * the owner accepted in Review, browsable in full, with its coverage
 * against the port items. Discovery is stage one of the journey: a
 * feature is not work yet, and selecting one here derives its migration
 * unit through the same items select route the Port Map file selection
 * uses. Only reads plus that one selection write happen here.
 */
export function FeaturesBrowser(props: ScreenProps) {
  const {
    api,
    graphVersion,
    onOpenProof,
    onSummary,
    onChips,
    onNavigate,
    urlParams,
    onUrlParams,
    onRefreshCounts,
  } = props
  const [features, setFeatures] = useState<DiscoveredFeatureView[] | null>(null)
  const [error, setError] = useState<ApiErrorClass | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [q, setQ] = useState(() => urlParams?.q ?? '')
  const [coverageFilter, setCoverageFilter] = useState<CoverageFilter>('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    try {
      const view = await api.features()
      setFeatures(view.features)
      setError(null)
    } catch (cause) {
      setError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
    }
  }, [api])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a finished job bumps graphVersion to refetch.
  useEffect(() => {
    void load()
  }, [load, graphVersion])

  const retry = useCallback(async (): Promise<void> => {
    setRetrying(true)
    try {
      await load()
    } finally {
      setRetrying(false)
    }
  }, [load])

  useEffect(() => {
    onUrlParams?.({ q: q === '' ? null : q })
  }, [q, onUrlParams])

  useEffect(() => {
    onChips(q === '' ? [] : [{ key: 'q', label: `Search: ${q}`, onRemove: () => setQ('') }])
  }, [q, onChips])

  const needle = q.trim().toLowerCase()
  const visible =
    features === null
      ? []
      : features.filter((feature) => {
          if (coverageFilter !== 'all' && feature.coverage !== coverageFilter) return false
          if (needle === '') return true
          return (
            feature.title.toLowerCase().includes(needle) ||
            feature.id.toLowerCase().includes(needle) ||
            feature.area.toLowerCase().includes(needle) ||
            feature.evidence.some((pointer) => pointer.toLowerCase().includes(needle))
          )
        })
  const selected = visible.find((feature) => feature.id === selectedId) ?? visible[0] ?? null

  useEffect(() => {
    if (features === null) {
      onSummary('')
      return
    }
    onSummary(`${exactCount(visible.length)} of ${exactCount(features.length)} features`)
  }, [features, visible.length, onSummary])

  useEffect(() => {
    return () => {
      onChips([])
      onSummary('')
    }
  }, [onChips, onSummary])

  if (error !== null && features === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <ErrorPanel
          error={error}
          onRetry={() => void retry()}
          retrying={retrying}
          title="The discovered features did not load"
        />
      </div>
    )
  }
  if (features === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <Skeleton rows={8} label="Loading discovered features" />
      </div>
    )
  }
  if (features.length === 0) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <section
          aria-label="No discovered features yet"
          className="grid min-h-[min(40vh,320px)] content-center justify-items-center gap-2 rounded-card border border-dashed border-rule-strong p-8 text-center"
        >
          <h2 className="text-title font-semibold text-text">No discovered features yet</h2>
          <p className="max-w-[52ch] text-body-sm text-muted">
            Discovered features are mined entries you accepted in Review. Accepting a mined entry
            records it here and creates no port item; you select what moves from here or from a file
            on the Port Map.
          </p>
          <div className="mt-1 flex flex-wrap justify-center gap-2">
            <Button onClick={() => onNavigate('review')}>Open Review</Button>
          </div>
        </section>
      </div>
    )
  }
  return (
    <div className="flex min-h-0 flex-col gap-3 px-6 py-5 max-[1000px]:px-4">
      <p className="max-w-[72ch] text-body-sm text-muted">
        Features are what mining found in the source. Coverage says how far port items already cover
        each feature nodes. Selecting a feature derives the migration unit for the file it touches;
        a feature spanning several files asks which one file to start with.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <TextInput
          label="Search features"
          icon="search"
          type="search"
          placeholder="Search features"
          value={q}
          onChange={setQ}
        />
        <Select
          label="Coverage filter"
          value={coverageFilter}
          options={[
            { value: 'all', label: 'All coverage' },
            { value: 'uncovered', label: FEATURE_COVERAGE_LABELS.uncovered },
            { value: 'partially-covered', label: FEATURE_COVERAGE_LABELS['partially-covered'] },
            { value: 'covered', label: FEATURE_COVERAGE_LABELS.covered },
          ]}
          onChange={(value) => setCoverageFilter(value as CoverageFilter)}
        />
      </div>
      {visible.length === 0 ? (
        <NoResultsEmptyState
          title="No features match these filters"
          description="Nothing matches the current search and coverage filter. Clear them to see every discovered feature again."
          onClear={() => {
            setQ('')
            setCoverageFilter('all')
          }}
        />
      ) : (
        <div className="flex flex-col gap-4 min-[1400px]:flex-row">
          <ul
            aria-label="Discovered features"
            className="flex min-w-0 flex-1 list-none flex-col gap-1 p-0"
          >
            {visible.map((feature) => (
              <li
                key={feature.id}
                className={`rounded-control border px-3 py-2 ${
                  selected?.id === feature.id ? 'border-rule-strong bg-surface-2' : 'border-rule'
                }`}
              >
                <Button
                  variant="link"
                  aria-label={`Show feature ${feature.id}`}
                  onClick={() => setSelectedId(feature.id)}
                >
                  <span className="font-mono text-caption text-muted">{feature.id}</span>{' '}
                  {feature.title}
                </Button>
                <p className="text-body-sm break-words text-text-2">
                  {feature.tier}, {feature.area}, coverage{' '}
                  {FEATURE_COVERAGE_LABELS[feature.coverage].toLowerCase()} (
                  {feature.coveredNodeIds.length} of {feature.sourceNodeIds.length} nodes covered)
                </p>
              </li>
            ))}
          </ul>
          {selected === null ? null : (
            <FeatureDetail
              api={api}
              feature={selected}
              onOpenProof={onOpenProof}
              onRefreshCounts={onRefreshCounts}
            />
          )}
        </div>
      )}
    </div>
  )
}

function FeatureDetail({
  api,
  feature,
  onOpenProof,
  onRefreshCounts,
}: {
  api: ScreenProps['api']
  feature: DiscoveredFeatureView
  onOpenProof(itemId: string): void
  onRefreshCounts?: ScreenProps['onRefreshCounts']
}) {
  return (
    <section
      aria-label={`Feature detail for ${feature.id}`}
      className="flex w-full flex-none flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3 min-[1400px]:w-80"
    >
      <h2 className="text-body font-semibold text-text">{feature.title}</h2>
      <p className="font-mono text-caption break-words text-muted">{feature.id}</p>
      <p className="text-body-sm break-words text-text-2">
        Tier {feature.tier}, area {feature.area}. Coverage{' '}
        {FEATURE_COVERAGE_LABELS[feature.coverage].toLowerCase()}: {feature.coveredNodeIds.length}{' '}
        of {feature.sourceNodeIds.length} source nodes are already covered by a port item.
      </p>
      {feature.rationale === undefined ? null : (
        <p className="text-body-sm break-words text-text-2">{feature.rationale}</p>
      )}
      <div>
        <h3 className="text-body-sm font-semibold text-text">Evidence</h3>
        <ul className="flex list-none flex-col gap-1 p-0">
          {feature.evidence.map((pointer) => (
            <li key={pointer} className="text-body-sm break-words text-text-2">
              {pointer}
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h3 className="text-body-sm font-semibold text-text">Source nodes</h3>
        <ul className="flex list-none flex-col gap-1 p-0">
          {feature.sourceNodeIds.map((nodeId) => (
            <li key={nodeId} className="font-mono text-caption break-all text-text-2">
              {nodeId}
            </li>
          ))}
        </ul>
      </div>
      <p className="text-caption text-muted">
        Accepted by {feature.acceptedBy} at {feature.acceptedAt} from proposal {feature.proposalKey}
        . Confidence {feature.confidence}.
      </p>
      <SelectUnitAction
        api={api}
        featureId={feature.id}
        onOpenProof={onOpenProof}
        onRefreshCounts={onRefreshCounts}
      />
    </section>
  )
}
