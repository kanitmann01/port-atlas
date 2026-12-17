import { type ReactNode, useCallback, useEffect, useId, useState } from 'react'
import { type ApiClient, ApiError as ApiErrorClass } from '../api/client.ts'
import type {
  BurnPointView,
  OverviewCharts as OverviewChartsData,
  ScopePointView,
} from '../api/types.ts'
import { BOARD_COLUMN_IDS, BOARD_COLUMN_LABELS } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import type { DestinationId } from '../shell/destination-ids.ts'

/**
 * Scope and burn charts (ticket #31): hand-drawn SVG over the recorded
 * event log, no chart dependency. Each chart carries its one-sentence
 * definition on a focusable line (visible text, with the same sentence as
 * its `title` for hover and focus tooltips), a population note, and an
 * as-of line. Series are never colour alone: the legend names each series
 * in words beside a distinct dash pattern, and a data table under each
 * chart carries the exact values for assistive technology and readers.
 * With no recorded history a chart shows its first-run state, never an
 * empty axis. Burn is cost observability only.
 */

export const SCOPE_DEFINITION =
  'Scope counts leaf items by board state over time from recorded events, and Done counts only items whose proof record passes with no behaviour-check failures, every Tier 0 to Tier 3 entry matched, genuinely-not-applicable with a structural rationale, or covered by an approved exception, with no mismatched, missing expected functionality or extraction-unavailable tier, approved exceptions and leanness breaches, and owner confirmation present, so linked, planned or checked items are not done.'

export const BURN_DEFINITION =
  'Burn shows token spend per run over time from recorded swarm and porting run events, for cost observability only and never as evidence of leanness or completion.'

const SCOPE_POPULATION =
  'Population: leaf items only (items that are not the parent of another item), entering the count at their first recorded queue, criteria or board event; skipped items leave the board count.'

const BURN_POPULATION =
  'Population: swarm and porting runs with recorded token usage; a run with no recorded tokens has no point.'

const NUMBER_FORMATTER = new Intl.NumberFormat('en-GB')

function formatNumber(value: number): string {
  return NUMBER_FORMATTER.format(value)
}

interface SeriesStyle {
  id: (typeof BOARD_COLUMN_IDS)[number]
  stroke: string
  dash?: string
}

const SCOPE_SERIES: SeriesStyle[] = [
  { id: 'waiting', stroke: 'var(--muted)', dash: '6 3' },
  { id: 'in-progress', stroke: 'var(--accent)' },
  { id: 'being-checked', stroke: 'var(--text-2)', dash: '2 3' },
  { id: 'blocked', stroke: 'var(--bad)', dash: '8 3 2 3' },
  { id: 'done', stroke: 'var(--live)' },
]

const WIDTH = 640
const HEIGHT = 220
const MARGIN = { left: 44, right: 16, top: 16, bottom: 34 }

function xFor(index: number, count: number): number {
  const plotWidth = WIDTH - MARGIN.left - MARGIN.right
  return count <= 1 ? MARGIN.left + plotWidth / 2 : MARGIN.left + (index * plotWidth) / (count - 1)
}

function yFor(value: number, max: number): number {
  const plotHeight = HEIGHT - MARGIN.top - MARGIN.bottom
  return MARGIN.top + plotHeight - (max <= 0 ? 0 : (value / max) * plotHeight)
}

function ChartFrame({
  definition,
  ariaLabel,
  maxLabel,
  firstAt,
  lastAt,
  children,
}: {
  definition: string
  ariaLabel: string
  maxLabel: string
  firstAt: string
  lastAt: string
  children: ReactNode
}) {
  const plotWidth = WIDTH - MARGIN.left - MARGIN.right
  const baseY = HEIGHT - MARGIN.bottom
  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      className="w-full"
      preserveAspectRatio="xMidYMid meet"
    >
      <title>{definition}</title>
      <line
        x1={MARGIN.left}
        y1={MARGIN.top}
        x2={MARGIN.left}
        y2={baseY}
        stroke="var(--rule-strong)"
      />
      <line
        x1={MARGIN.left}
        y1={baseY}
        x2={MARGIN.left + plotWidth}
        y2={baseY}
        stroke="var(--rule-strong)"
      />
      <text
        x={MARGIN.left - 6}
        y={MARGIN.top + 4}
        textAnchor="end"
        fill="var(--muted)"
        fontSize="11"
      >
        {maxLabel}
      </text>
      <text x={MARGIN.left} y={HEIGHT - 10} fill="var(--muted)" fontSize="11">
        {firstAt}
      </text>
      <text
        x={MARGIN.left + plotWidth}
        y={HEIGHT - 10}
        textAnchor="end"
        fill="var(--muted)"
        fontSize="11"
      >
        {lastAt}
      </text>
      {children}
    </svg>
  )
}

function SeriesLegend({
  entries,
}: {
  entries: Array<{ label: string; value: string; stroke: string; dash?: string | undefined }>
}) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1" aria-label="Latest series values">
      {entries.map((entry) => (
        <li key={entry.label} className="flex items-center gap-1.5 text-body-sm text-text-2">
          <svg aria-hidden="true" className="h-3 w-8 flex-none" viewBox="0 0 32 12">
            <line
              x1="1"
              y1="6"
              x2="31"
              y2="6"
              stroke={entry.stroke}
              strokeWidth="2"
              strokeDasharray={entry.dash}
            />
          </svg>
          <span>
            {entry.label}: {entry.value}
          </span>
        </li>
      ))}
    </ul>
  )
}

function DefinitionLine({ id, definition }: { id: string; definition: string }) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: the definition must take keyboard focus so its title reads on hover or focus (ticket #31).
    <p id={id} tabIndex={0} title={definition} className="max-w-[72ch] text-body-sm text-text-2">
      {definition}
    </p>
  )
}

function ChartSection({
  title,
  definition,
  population,
  asOf,
  stale,
  truncated,
  firstRunTitle,
  firstRunBody,
  firstRunAction,
  onNavigate,
  children,
}: {
  title: string
  definition: string
  population: string
  asOf: string | null
  stale: boolean
  truncated: boolean
  firstRunTitle: string
  firstRunBody: string
  firstRunAction: { label: string; to: DestinationId }
  onNavigate: (to: DestinationId) => void
  children: ReactNode
}) {
  const headingId = useId()
  const definitionId = useId()
  const isFirstRun = children === null
  return (
    <section
      aria-labelledby={headingId}
      aria-describedby={definitionId}
      className="rounded-card border border-rule bg-surface p-4"
    >
      <h2 id={headingId} className="text-title font-semibold text-text">
        {title}
      </h2>
      <DefinitionLine id={definitionId} definition={definition} />
      <p className="mt-1 max-w-[72ch] text-body-sm text-muted">{population}</p>
      {isFirstRun ? (
        <div className="mt-3 grid justify-items-start gap-2 rounded-card border border-dashed border-rule-strong p-4">
          <h3 className="text-body font-semibold text-text">{firstRunTitle}</h3>
          <p className="max-w-[62ch] text-body-sm text-muted">{firstRunBody}</p>
          <Button onClick={() => onNavigate(firstRunAction.to)}>{firstRunAction.label}</Button>
        </div>
      ) : (
        children
      )}
      <p className="mt-2 text-body-sm text-muted">
        {asOf === null ? 'No recorded events yet.' : `As of ${asOf}.`}
        {truncated ? ' Points are capped; the table shows the capped points.' : ''}
        {stale ? ' The graph is stale, so read these series with the counts banner above.' : ''}
      </p>
    </section>
  )
}

function ScopeChart({ points }: { points: ScopePointView[] }) {
  const max = Math.max(1, ...points.map((point) => point.total))
  const last = points.at(-1)
  const first = points[0]
  if (last === undefined || first === undefined) return null
  const summary = `Scope chart, ${points.length} points from ${first.at} to ${last.at}. Last point: ${BOARD_COLUMN_IDS.map((id) => `${BOARD_COLUMN_LABELS[id]} ${last[id]}`).join(', ')}.`
  return (
    <>
      <ChartFrame
        definition={SCOPE_DEFINITION}
        ariaLabel={summary}
        maxLabel={formatNumber(max)}
        firstAt={first.at}
        lastAt={last.at}
      >
        {SCOPE_SERIES.map((series) => (
          <polyline
            key={series.id}
            fill="none"
            stroke={series.stroke}
            strokeWidth="2"
            strokeDasharray={series.dash}
            points={points
              .map((point, index) => `${xFor(index, points.length)},${yFor(point[series.id], max)}`)
              .join(' ')}
          />
        ))}
        {SCOPE_SERIES.map((series) =>
          points.map((point, index) => (
            <circle
              key={`${series.id}-${point.at}`}
              cx={xFor(index, points.length)}
              cy={yFor(point[series.id], max)}
              r="3"
              fill="var(--surface)"
              stroke={series.stroke}
              strokeWidth="2"
            />
          )),
        )}
      </ChartFrame>
      <SeriesLegend
        entries={SCOPE_SERIES.map((series) => ({
          label: BOARD_COLUMN_LABELS[series.id],
          value: formatNumber(last[series.id]),
          stroke: series.stroke,
          dash: series.dash,
        }))}
      />
      <div className="mt-2 max-h-64 overflow-auto">
        <table className="w-full text-body-sm text-text-2">
          <caption className="pb-1 text-left text-body-sm text-muted">
            Scope chart data, one row per point.
          </caption>
          <thead>
            <tr className="border-b border-rule text-left">
              <th scope="col" className="px-2 py-1 font-semibold">
                Recorded at
              </th>
              {BOARD_COLUMN_IDS.map((id) => (
                <th key={id} scope="col" className="px-2 py-1 text-right font-semibold">
                  {BOARD_COLUMN_LABELS[id]}
                </th>
              ))}
              <th scope="col" className="px-2 py-1 text-right font-semibold">
                Total
              </th>
            </tr>
          </thead>
          <tbody>
            {points.map((point) => (
              <tr key={point.at} className="border-b border-rule">
                <td className="px-2 py-1">{point.at}</td>
                {BOARD_COLUMN_IDS.map((id) => (
                  <td key={id} className="px-2 py-1 text-right">
                    {formatNumber(point[id])}
                  </td>
                ))}
                <td className="px-2 py-1 text-right">{formatNumber(point.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}

function BurnChart({ points }: { points: BurnPointView[] }) {
  const max = Math.max(1, ...points.map((point) => point.tokens))
  const last = points.at(-1)
  const first = points[0]
  if (last === undefined || first === undefined) return null
  const summary = `Burn chart, ${points.length} runs from ${first.at} to ${last.at}. Last run ${last.runId} used ${formatNumber(last.tokens)} tokens.`
  return (
    <>
      <ChartFrame
        definition={BURN_DEFINITION}
        ariaLabel={summary}
        maxLabel={formatNumber(max)}
        firstAt={first.at}
        lastAt={last.at}
      >
        <polyline
          fill="none"
          stroke="var(--accent)"
          strokeWidth="2"
          points={points
            .map((point, index) => `${xFor(index, points.length)},${yFor(point.tokens, max)}`)
            .join(' ')}
        />
        {points.map((point, index) => (
          <circle
            key={point.runId}
            cx={xFor(index, points.length)}
            cy={yFor(point.tokens, max)}
            r="3"
            fill="var(--surface)"
            stroke="var(--accent)"
            strokeWidth="2"
          />
        ))}
      </ChartFrame>
      <SeriesLegend
        entries={[
          {
            label: 'Tokens last run',
            value: `${last.runId}: ${formatNumber(last.tokens)}`,
            stroke: 'var(--accent)',
          },
        ]}
      />
      <div className="mt-2 max-h-64 overflow-auto">
        <table className="w-full text-body-sm text-text-2">
          <caption className="pb-1 text-left text-body-sm text-muted">
            Burn chart data, one row per run.
          </caption>
          <thead>
            <tr className="border-b border-rule text-left">
              <th scope="col" className="px-2 py-1 font-semibold">
                Run
              </th>
              <th scope="col" className="px-2 py-1 font-semibold">
                Recorded at
              </th>
              <th scope="col" className="px-2 py-1 text-right font-semibold">
                Tokens
              </th>
            </tr>
          </thead>
          <tbody>
            {points.map((point) => (
              <tr key={point.runId} className="border-b border-rule">
                <td className="px-2 py-1">{point.runId}</td>
                <td className="px-2 py-1">{point.at}</td>
                <td className="px-2 py-1 text-right">{formatNumber(point.tokens)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}

export function OverviewCharts({
  api,
  stale,
  graphVersion,
  onNavigate,
}: {
  api: ApiClient
  stale: boolean
  graphVersion: number
  onNavigate: (to: DestinationId) => void
}) {
  const [charts, setCharts] = useState<OverviewChartsData | null>(null)
  const [loadError, setLoadError] = useState<ApiErrorClass | null>(null)
  const [retrying, setRetrying] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    try {
      setCharts(await api.overviewCharts())
      setLoadError(null)
    } catch (cause) {
      setLoadError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
    }
  }, [api])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a finished job bumps graphVersion to re-read.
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

  if (loadError !== null && charts === null) {
    return (
      <ErrorPanel
        error={loadError}
        onRetry={() => void retry()}
        retrying={retrying}
        title="The scope and burn charts did not load"
      />
    )
  }

  if (charts === null) {
    return <Skeleton rows={4} label="Loading scope and burn charts" />
  }

  return (
    <div className="flex flex-col gap-4">
      <ChartSection
        title="Scope chart"
        definition={SCOPE_DEFINITION}
        population={SCOPE_POPULATION}
        asOf={charts.asOf}
        stale={stale}
        truncated={charts.scope.truncated}
        firstRunTitle="No scope history yet"
        firstRunBody="Scope points fill from recorded queue, criteria and board events as leaf items move. Nothing is counted until the first such event is recorded, and no chart is drawn from an empty axis."
        firstRunAction={{ label: 'Open the Board', to: 'board' }}
        onNavigate={onNavigate}
      >
        {charts.scope.points.length === 0 ? null : <ScopeChart points={charts.scope.points} />}
      </ChartSection>
      <ChartSection
        title="Burn chart"
        definition={BURN_DEFINITION}
        population={BURN_POPULATION}
        asOf={charts.asOf}
        stale={stale}
        truncated={charts.burn.truncated}
        firstRunTitle="No burn history yet"
        firstRunBody="Burn points fill from recorded swarm and porting run events as runs finish and report token usage. Nothing is drawn until a run records tokens, and no empty axis is shown."
        firstRunAction={{ label: 'Open Runs', to: 'runs' }}
        onNavigate={onNavigate}
      >
        {charts.burn.points.length === 0 ? null : <BurnChart points={charts.burn.points} />}
      </ChartSection>
    </div>
  )
}
