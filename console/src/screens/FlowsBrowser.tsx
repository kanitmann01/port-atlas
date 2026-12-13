import { useEffect, useRef, useState } from 'react'
import type { Provenance } from '../../../src/shared/vocab.ts'
import type { ApiError } from '../api/client.ts'
import type { GraphNode } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { FirstRunEmptyState } from '../kit/FirstRunEmptyState.tsx'
import { Icon } from '../kit/Icon.tsx'
import { NoResultsEmptyState } from '../kit/NoResultsEmptyState.tsx'
import { ProvenanceChip } from '../kit/ProvenanceChip.tsx'
import { Select } from '../kit/Select.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import { exactCount } from '../shell/counts.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import {
  type FlowStepReference,
  type FlowStepView,
  pickerCountText,
  referenceTierLabels,
} from './flows-view.ts'
import { FLOW_PICKER_LIMIT, useFlowPicker, useFlowSteps } from './use-flows.ts'

type ProvenanceFilter = 'all' | 'parsed' | 'confirmed'

function provenanceOf(node: GraphNode): Provenance | null {
  const value = node.provenance
  return value === 'parsed' || value === 'proposed' || value === 'confirmed' || value === 'override'
    ? value
    : null
}

/**
 * The flows explorer once a build exists (ticket 100, under D14 and D23): a
 * picker of Flow nodes from the map list reads, then the selected flow's
 * steps read through its detail edges and ordered by step index. Read-only:
 * this screen writes nothing and starts nothing beyond the shared build
 * action in its first-run and stale states.
 */
export function FlowsBrowser(props: ScreenProps) {
  const { api, keyHandler, onPeek, onOpen, graphVersion, startBuild, onSummary, onChips } = props
  const [q, setQ] = useState('')
  const [provenanceFilter, setProvenanceFilter] = useState<ProvenanceFilter>('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const picker = useFlowPicker(api, q, graphVersion)
  const flows = picker.flows
  // Provenance told apart (ticket #18): parsed flows are documented facts,
  // confirmed flows are accepted proposals. Unaccepted proposals never reach
  // this picker; they stay in Review only.
  const visibleFlows =
    provenanceFilter === 'all'
      ? flows
      : flows.filter((flow) => provenanceOf(flow) === provenanceFilter)
  const selected = visibleFlows.find((flow) => flow.id === selectedId) ?? visibleFlows[0] ?? null
  const selectedIndex = selected === null ? 0 : Math.max(0, visibleFlows.indexOf(selected))
  const steps = useFlowSteps(api, selected?.id ?? null)
  const pickerRef = useRef<HTMLDivElement | null>(null)

  // The list keys, matching the Port map list: j and k move, Space peeks the
  // flow node, Enter opens it as a page.
  useEffect(() => {
    keyHandler.current = {
      move: (delta) => {
        if (visibleFlows.length === 0) return
        const next = Math.min(Math.max(selectedIndex + delta, 0), visibleFlows.length - 1)
        const flow = visibleFlows[next]
        if (flow !== undefined) setSelectedId(flow.id)
        pickerRef.current?.focus()
      },
      peek: () => {
        if (selected !== null) onPeek(selected.id)
      },
      open: () => {
        if (selected !== null) onOpen(selected.id)
      },
    }
    return () => {
      keyHandler.current = null
    }
  })

  useEffect(() => {
    onChips(q === '' ? [] : [{ key: 'q', label: `Search: ${q}`, onRemove: () => setQ('') }])
  }, [q, onChips])

  useEffect(() => {
    if (flows.length === 0) {
      onSummary('')
      return
    }
    onSummary(`${exactCount(flows.length)} of ${exactCount(picker.total)} flows`)
  }, [flows.length, picker.total, onSummary])

  useEffect(() => {
    return () => {
      onChips([])
      onSummary('')
    }
  }, [onChips, onSummary])

  const truncated = flows.length < picker.total
  return (
    <div className="flex h-full min-h-0 flex-col px-6 py-4 max-[1000px]:px-4">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Select
          label="Provenance"
          value={provenanceFilter}
          options={[
            { value: 'all', label: 'All provenances' },
            { value: 'parsed', label: 'Parsed (documented)' },
            { value: 'confirmed', label: 'Confirmed (accepted proposals)' },
          ]}
          onChange={(value) => setProvenanceFilter(value as ProvenanceFilter)}
        />
        <TextInput
          label="Search flows"
          icon="search"
          type="search"
          placeholder="Search flows"
          value={q}
          onChange={setQ}
        />
        {flows.length === 0 ? null : (
          <span className="ml-auto flex flex-wrap items-center gap-2 text-body-sm text-muted tabular-nums">
            <span>{pickerCountText(flows.length, picker.total, q)}</span>
            {truncated ? (
              <span>
                One read returns at most {FLOW_PICKER_LIMIT} flows. Narrow the search to reach the
                rest.
              </span>
            ) : null}
          </span>
        )}
      </div>
      {picker.error === null ? null : (
        <div className="mb-3">
          <ErrorPanel
            error={picker.error}
            onRetry={picker.retry}
            title="The flows list did not load"
          />
        </div>
      )}
      {flows.length > 0 && visibleFlows.length === 0 && !picker.loading ? (
        <NoResultsEmptyState
          title="No flows with this provenance"
          description={`No loaded flow is ${provenanceFilter === 'parsed' ? 'parsed (documented)' : 'confirmed (an accepted proposal)'}. Show every provenance to see all ${flows.length} loaded flows.`}
          clearLabel="Show all provenances"
          onClear={() => setProvenanceFilter('all')}
        />
      ) : (
        <FlowsContent
          loading={picker.loading}
          error={picker.error}
          flows={visibleFlows}
          q={q}
          selectedIndex={selectedIndex}
          pickerRef={pickerRef}
          onSelect={setSelectedId}
          onOpen={onOpen}
          onClear={() => setQ('')}
          onRebuild={startBuild}
          steps={steps}
          flow={selected}
        />
      )}
      {q === '' && flows.length > 0 ? (
        <p className="pt-2 text-caption text-muted">
          j and k move, Space peeks, Enter opens the flow. A step link opens its node in the Port
          map.
        </p>
      ) : null}
    </div>
  )
}

interface FlowsContentProps {
  loading: boolean
  error: ApiError | null
  flows: GraphNode[]
  q: string
  selectedIndex: number
  pickerRef: React.RefObject<HTMLDivElement | null>
  onSelect(id: string): void
  onOpen(id: string): void
  onClear(): void
  onRebuild(): void
  steps: ReturnType<typeof useFlowSteps>
  flow: GraphNode | null
}

/** The picker and steps area: loading, error, first-run, no-results, or the explorer. */
function FlowsContent(props: FlowsContentProps) {
  const { loading, error, flows, q, selectedIndex, onSelect, onOpen, onClear, onRebuild } = props
  if (flows.length === 0) {
    if (loading) return <Skeleton rows={10} label="Loading the flows list" />
    if (error !== null) return null
    if (q !== '') {
      return (
        <NoResultsEmptyState
          title="No flows match this search"
          description={`Nothing matches search "${q}". Clear the search to see every flow again.`}
          clearLabel="Clear search"
          onClear={onClear}
        />
      )
    }
    return (
      <FirstRunEmptyState
        title="No flows recorded"
        description="Flows show how a feature is used, step by step across both repositories. This build registered no Flow or FlowStep records: rebuilding the graph parses the documented flows into those records here."
        action={{ label: 'Rebuild the graph', onClick: onRebuild }}
      />
    )
  }
  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 min-[1000px]:grid-cols-[minmax(16rem,22rem)_1fr]">
      <FlowPickerList
        flows={flows}
        selectedIndex={selectedIndex}
        pickerRef={props.pickerRef}
        onSelect={onSelect}
        onOpen={onOpen}
      />
      <FlowStepsPane flow={props.flow} steps={props.steps} onOpen={onOpen} />
    </div>
  )
}

/** The flow picker listbox: one row per Flow node, selected by click or keys. */
function FlowPickerList({
  flows,
  selectedIndex,
  pickerRef,
  onSelect,
  onOpen,
}: {
  flows: GraphNode[]
  selectedIndex: number
  pickerRef: React.RefObject<HTMLDivElement | null>
  onSelect(id: string): void
  onOpen(id: string): void
}) {
  return (
    <div
      ref={pickerRef}
      role="listbox"
      aria-label="Flows"
      aria-activedescendant={`flow-row-${selectedIndex}`}
      tabIndex={0}
      className="min-h-0 overflow-auto rounded-card border border-rule focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
    >
      {flows.map((flow, index) => (
        <FlowRow
          key={flow.id}
          flow={flow}
          index={index}
          selected={index === selectedIndex}
          onSelect={onSelect}
          onOpen={onOpen}
        />
      ))}
    </div>
  )
}

function FlowRow({
  flow,
  index,
  selected,
  onSelect,
  onOpen,
}: {
  flow: GraphNode
  index: number
  selected: boolean
  onSelect(id: string): void
  onOpen(id: string): void
}) {
  const stepCount = typeof flow.props.stepCount === 'number' ? flow.props.stepCount : null
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the listbox owns the keys through aria-activedescendant.
    <div
      id={`flow-row-${index}`}
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      aria-label={`${flow.label}, ${flow.kind}, ${flow.repo}`}
      onClick={() => onSelect(flow.id)}
      onDoubleClick={() => onOpen(flow.id)}
      className={`flex h-[var(--row-h)] w-full items-center gap-3 border-b border-rule px-[var(--cell-x)] text-body-sm ${
        selected ? 'bg-surface-2' : 'bg-transparent'
      }`}
    >
      <span aria-hidden="true" className="flex w-4 flex-none justify-center text-accent">
        {selected ? <Icon name="caret" /> : null}
      </span>
      <span className="min-w-0 flex-1 truncate text-text" title={flow.label}>
        {flow.label}
      </span>
      {provenanceOf(flow) === null ? null : (
        <ProvenanceChip provenance={provenanceOf(flow) as Provenance} />
      )}
      {stepCount === null ? null : (
        <span className="flex-none text-muted tabular-nums">{stepCount} steps</span>
      )}
      <span className="w-24 flex-none truncate text-muted" title={flow.repo}>
        {flow.repo}
      </span>
    </div>
  )
}

/** The selected flow's steps, in order, each with its tier trace and onward links. */
function FlowStepsPane({
  flow,
  steps,
  onOpen,
}: {
  flow: GraphNode | null
  steps: ReturnType<typeof useFlowSteps>
  onOpen(id: string): void
}) {
  if (flow === null) return null
  return (
    <section
      aria-label={`Steps of ${flow.label}`}
      className="min-h-0 overflow-auto rounded-card border border-rule px-[var(--cell-x)] py-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-title font-semibold break-words text-text">{flow.label}</h2>
        {provenanceOf(flow) === null ? null : (
          <ProvenanceChip provenance={provenanceOf(flow) as Provenance} />
        )}
      </div>
      <p className="pb-2 text-body-sm text-muted">
        {flow.kind} · {flow.repo}
        {typeof flow.props.stepCount === 'number' ? ` · ${flow.props.stepCount} steps` : ''}
      </p>
      {steps.error !== null ? (
        <ErrorPanel error={steps.error} onRetry={steps.retry} title="The flow steps did not load" />
      ) : steps.loading ? (
        <Skeleton rows={6} label="Loading the flow steps" />
      ) : steps.steps.length === 0 ? (
        <p className="text-body-sm text-muted">This flow has no steps in the current build.</p>
      ) : (
        <ol>
          {steps.steps.map((step) => (
            <FlowStepItem key={step.id} step={step} onOpen={onOpen} />
          ))}
        </ol>
      )}
    </section>
  )
}

/** One step: its index and text, its tier trace, its links, and unmatched names. */
function FlowStepItem({ step, onOpen }: { step: FlowStepView; onOpen(id: string): void }) {
  return (
    <li className="border-t border-rule py-3">
      <p className="flex flex-wrap items-baseline gap-2">
        <span className="flex-none text-body-sm text-muted tabular-nums">
          Step {step.index ?? '?'}
        </span>
        <span className="min-w-0 flex-1 text-body break-words text-text" title={step.label}>
          {step.label}
        </span>
      </p>
      {step.references.length === 0 ? (
        <p className="pt-1 text-body-sm text-muted">No referenced nodes named in this step.</p>
      ) : (
        <ul className="pt-1">
          {step.references.map((reference) => (
            <FlowStepReferenceRow key={reference.id} reference={reference} onOpen={onOpen} />
          ))}
        </ul>
      )}
      {step.unknownNames.length === 0 ? null : (
        <p className="pt-1 text-body-sm text-muted">
          Unmatched names in the source step: {step.unknownNames.join(', ')}
        </p>
      )}
      {step.caseVariantNames.length === 0 ? null : (
        <p className="pt-1 text-body-sm text-muted">
          Case variants in the source step: {step.caseVariantNames.join(', ')}
        </p>
      )}
    </li>
  )
}

/**
 * One referenced node: an onward link into its Port Map page, and its tier
 * trace in glyphs and words from the tiers field carried for that node.
 */
function FlowStepReferenceRow({
  reference,
  onOpen,
}: {
  reference: FlowStepReference
  onOpen(id: string): void
}) {
  const tiers = reference.node === null ? [] : (reference.node.tiers ?? [])
  const labels = referenceTierLabels(reference)
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 py-0.5">
      <Button
        variant="link"
        onClick={() => onOpen(reference.id)}
        aria-label={`${reference.label}, ${reference.kind}, ${reference.repo}`}
      >
        {reference.label}
      </Button>
      <span className="text-body-sm text-muted">
        {reference.kind} · {reference.repo}
      </span>
      {tiers.length === 0 ? (
        <span className="text-body-sm text-text-2">Tier unknown</span>
      ) : (
        tiers.map((tier, tierIndex) => (
          <span key={tier} className="inline-flex items-center gap-1 text-body-sm text-text-2">
            <Icon name={tier} />
            <span>{labels[tierIndex] ?? tier}</span>
          </span>
        ))
      )}
    </li>
  )
}
