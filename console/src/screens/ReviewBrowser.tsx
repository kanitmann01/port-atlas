import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react'
import { isLegacyExtractionGapException } from '../../../src/shared/vocab.ts'
import { type ApiError, ApiError as ApiErrorClass } from '../api/client.ts'
import type {
  EditProposalInput,
  ProposalKindView,
  ReviewProposalView,
  ReviewQueueView,
} from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { Chip } from '../kit/Chip.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { FirstRunEmptyState } from '../kit/FirstRunEmptyState.tsx'
import { Icon } from '../kit/Icon.tsx'
import { NoResultsEmptyState } from '../kit/NoResultsEmptyState.tsx'
import { ProvenanceChip } from '../kit/ProvenanceChip.tsx'
import { Select } from '../kit/Select.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { Textarea } from '../kit/Textarea.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { noPortItemsSentence } from './no-items-empty.ts'
import { actingLabel, useActingIdentity } from './use-acting-identity.ts'

const KIND_LABELS: Record<ProposalKindView, string> = {
  ontology: 'Ontology',
  feature: 'Feature',
  ports_to: 'Ports to',
  tracked_by: 'Tracked by',
  flow: 'Flow',
  advisor: 'Advisor proposal',
  criteria: 'Criteria draft',
}

const KIND_ORDER = Object.keys(KIND_LABELS) as ProposalKindView[]

const DECISION_LABELS: Record<string, string> = {
  accepted: 'Accepted',
  rejected: 'Rejected',
  duplicate: 'Duplicate',
  snoozed: 'Snoozed',
  pending: 'Pending',
}

interface Refusal {
  code: string
  message: string
  why?: string | undefined
  fix?: string | undefined
  preserved?: string | undefined
}

function refusalOf(cause: unknown): Refusal {
  if (cause instanceof ApiErrorClass) {
    return {
      code: cause.code,
      message: cause.message,
      why: cause.why,
      fix: cause.fix,
      preserved: cause.preserved,
    }
  }
  return {
    code: 'LOCAL_VALIDATION',
    message: 'The action did not run. Check the fields, then retry.',
  }
}

/**
 * One advisor index row (ticket #97): a gate-blocking pending note, found
 * from the board gate blockers and enriched through the item read route.
 * Disposition stays on the proof detail criteria section (D32): this row
 * carries the note text and its pending disposition, and routes there.
 */
interface AdvisorIndexRow {
  itemId: string
  itemTitle: string
  noteId: string
  noteText: string
  evidence: string[]
  blocker: string
  criteriaRevision: number | null
}

function pendingNoteIds(blockers: string[]): Array<{ id: string; blocker: string }> {
  const found: Array<{ id: string; blocker: string }> = []
  for (const blocker of blockers) {
    if (!blocker.includes('neither converted')) continue
    const match = /advisor note "([^"]+)"/.exec(blocker)
    if (match !== null) found.push({ id: match[1] as string, blocker })
  }
  return found
}

interface EditDraft {
  title: string
  note: string
  typesText: string
  relationsText: string
}

function ontologyParts(proposal: ReviewProposalView): {
  types: EditProposalInput['types']
  relations: EditProposalInput['relations']
} {
  if (proposal.kind !== 'ontology') return { types: undefined, relations: undefined }
  const content = proposal.content as { types?: unknown; relations?: unknown } | null
  return {
    types: Array.isArray(content?.types)
      ? (content.types as EditProposalInput['types'])
      : undefined,
    relations: Array.isArray(content?.relations)
      ? (content.relations as EditProposalInput['relations'])
      : undefined,
  }
}

function draftOf(proposal: ReviewProposalView): EditDraft {
  const { types, relations } = ontologyParts(proposal)
  return {
    title: proposal.title,
    note: proposal.note ?? '',
    typesText: types === undefined ? '' : JSON.stringify(types, null, 2),
    relationsText: relations === undefined ? '' : JSON.stringify(relations, null, 2),
  }
}

/**
 * The advisor attach clause (ticket 162): notes an accepted advisor
 * proposal attached to the item criteria, or why none attached. Empty for
 * every other outcome, so non-advisor notices stay as they were.
 */
function advisorAttachNotice(
  attached: string[] | undefined,
  skipped: string | undefined,
  itemId: string | null,
): string {
  if (attached !== undefined && attached.length > 0) {
    return ` Attached ${attached.length} advisor note${attached.length === 1 ? '' : 's'} to ${itemId ?? 'the item'} criteria.`
  }
  if (skipped === 'no-criteria') {
    return ` Advisor notes were not attached because ${itemId ?? 'the item'} has no criteria yet: draft criteria first, then attach from proof detail.`
  }
  if (skipped === 'unknown-item') {
    return ' Advisor notes were not attached because the item this proposal names is not recorded.'
  }
  return ''
}

/**
 * The criteria-draft acceptance clause (ticket 203): accepting saves an
 * unapproved draft revision only. It reports the revision or why nothing was
 * saved, and always says criteria approval remains the owner gate.
 */
function criteriaDraftNotice(
  drafted: { itemId: string; revision: number } | null | undefined,
  skipped: string | undefined,
): string {
  if (drafted !== undefined && drafted !== null) {
    return ` Saved criteria entries as draft revision ${drafted.revision} on ${drafted.itemId}: no criteria was approved, no advisor note was converted, and no porting started; approve the criteria revision on the proof detail.`
  }
  if (skipped === 'unknown-item') {
    return ' Criteria entries were not saved because the item this proposal names is not recorded.'
  }
  if (skipped === 'production-criteria') {
    return ' Criteria entries were not saved because a validation decision never overwrites production criteria.'
  }
  return ''
}

function contentLines(proposal: ReviewProposalView): string[] {
  if (proposal.kind === 'ontology') {
    const { types, relations } = ontologyParts(proposal)
    return [
      ...(types ?? []).map((term) => `Type ${term.name}: ${term.definition}`),
      ...(relations ?? []).map(
        (relation) =>
          `Relation ${relation.name}: ${(relation.from ?? []).join(', ')} to ${(relation.to ?? []).join(', ')}: ${relation.definition}`,
      ),
    ]
  }
  if (proposal.kind === 'advisor') {
    const content = proposal.content as {
      module?: unknown
      notes?: Array<{ id?: unknown; text?: unknown }>
    } | null
    return [
      ...(typeof content?.module === 'string' ? [`Module ${content.module}`] : []),
      ...(Array.isArray(content?.notes)
        ? content.notes.map((note) => `Note ${String(note.id)}: ${String(note.text)}`)
        : []),
    ]
  }
  if (proposal.kind === 'criteria') {
    const content = proposal.content as {
      itemId?: unknown
      entries?: Array<{
        id?: unknown
        tier?: unknown
        currentBehaviour?: unknown
        expectedBehaviour?: unknown
        evidence?: unknown
      }>
    } | null
    return [
      ...(typeof content?.itemId === 'string' ? [`Item ${content.itemId}`] : []),
      ...(Array.isArray(content?.entries)
        ? content.entries.map(
            (entry) =>
              `Criterion ${String(entry.id)} (${String(entry.tier)}): current ${String(entry.currentBehaviour)}; expected ${String(entry.expectedBehaviour)}; evidence ${Array.isArray(entry.evidence) ? entry.evidence.join(', ') : ''}`,
          )
        : []),
    ]
  }
  return [JSON.stringify(proposal.content, null, 2)]
}

/**
 * The owner decision queue (ticket #97, work queue archetype): pending
 * swarm proposals with their content and evidence shown before any
 * decision action, the six core actions behind labelled controls, the
 * incomplete-decision repairs, and the read-only advisor note index.
 * The index rows come from the board criteria gate blockers, enriched
 * per item through the item read route, and each row routes to the
 * proof detail criteria section: Review offers no criteria action of
 * its own (D32). Keyboard follows the board pattern: Tab reaches every
 * control in reading order, and the arrow keys or j and k move between
 * proposal cards.
 */
export function ReviewBrowser(props: ScreenProps) {
  const {
    api,
    status,
    keyHandler,
    graphVersion,
    onSummary,
    onChips,
    onOpenProof,
    onRefreshCounts,
  } = props
  const actingIdentity = useActingIdentity(api)
  const actingText = actingLabel(actingIdentity)
  const [view, setView] = useState<ReviewQueueView | null>(null)
  const viewRef = useRef<ReviewQueueView | null>(null)
  const [loadError, setLoadError] = useState<ApiError | null>(null)
  const [reloadError, setReloadError] = useState<Refusal | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [advisorRows, setAdvisorRows] = useState<AdvisorIndexRow[] | null>(null)
  const [boardItemCount, setBoardItemCount] = useState<number | null>(null)
  const [advisorError, setAdvisorError] = useState<Refusal | null>(null)
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [refusal, setRefusal] = useState<{ key: string; scope: string; refusal: Refusal } | null>(
    null,
  )
  const [notice, setNotice] = useState<string | null>(null)
  const [kindFilter, setKindFilter] = useState<string>('all')
  const [needsReread, setNeedsReread] = useState(status?.stale === true)
  const [sessionDecided, setSessionDecided] = useState(0)
  const [duplicateOf, setDuplicateOf] = useState<Record<string, string>>({})
  const [rejectReasons, setRejectReasons] = useState<Record<string, string>>({})
  const [editOpen, setEditOpen] = useState<Record<string, boolean>>({})
  const [editDrafts, setEditDrafts] = useState<Record<string, EditDraft>>({})
  const cardRefs = useRef(new Map<string, HTMLElement>())

  const loadAdvisorIndex = useCallback(async (): Promise<void> => {
    try {
      const board = await api.board()
      setBoardItemCount(board.rows.length)
      const rows: AdvisorIndexRow[] = []
      for (const card of board.rows) {
        const pending = pendingNoteIds(card.gateBlockers)
        if (pending.length === 0) continue
        const itemView = await api.item(card.itemId)
        if (itemView.criteria === null) continue
        for (const { id, blocker } of pending) {
          if (!itemView.gate.pendingNotes.includes(id)) continue
          const note = itemView.criteria.advisorNotes.find((candidate) => candidate.id === id)
          if (note === undefined || note.disposition !== undefined) continue
          rows.push({
            itemId: card.itemId,
            itemTitle: itemView.item.title,
            noteId: note.id,
            noteText: note.text,
            evidence: note.evidence ?? [],
            blocker,
            criteriaRevision: itemView.criteriaRevision,
          })
        }
      }
      setAdvisorRows(rows)
      setAdvisorError(null)
    } catch (cause) {
      setAdvisorError(refusalOf(cause))
    }
  }, [api])

  const load = useCallback(
    async (mode: 'initial' | 'reread' | 'afterWrite'): Promise<void> => {
      try {
        const queue = await api.reviewQueue()
        viewRef.current = queue
        setView(queue)
        setLoadError(null)
        setReloadError(null)
        if (mode === 'reread') {
          setNeedsReread(false)
          setRefusal(null)
          setNotice(null)
        }
        if (mode === 'afterWrite') setRefusal(null)
        await loadAdvisorIndex()
      } catch (cause) {
        const failed = refusalOf(cause)
        if (viewRef.current === null && mode === 'initial') {
          setLoadError(cause instanceof ApiErrorClass ? cause : (cause as ApiError))
        } else {
          setReloadError(failed)
        }
      }
    },
    [api, loadAdvisorIndex],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: a finished job bumps graphVersion to refetch.
  useEffect(() => {
    viewRef.current = null
    setView(null)
    void load('initial')
  }, [load, graphVersion])

  const retry = useCallback(async (): Promise<void> => {
    setRetrying(true)
    try {
      await load(viewRef.current === null ? 'initial' : 'reread')
    } finally {
      setRetrying(false)
    }
  }, [load])

  const visibleItems = (view?.items ?? []).filter(
    (item) => kindFilter === 'all' || item.kind === kindFilter,
  )

  const focusProposal = useCallback(
    (from: HTMLElement | null, delta: number): void => {
      const elements = visibleItems
        .map((item) => cardRefs.current.get(item.key))
        .filter((element): element is HTMLElement => element !== undefined)
      if (elements.length === 0) return
      const activeCard = from?.closest<HTMLElement>('[data-review-proposal]') ?? from
      const current =
        activeCard === null || activeCard === undefined ? -1 : elements.indexOf(activeCard)
      const next =
        current < 0
          ? elements[0]
          : elements[Math.min(elements.length - 1, Math.max(0, current + delta))]
      next?.focus()
    },
    [visibleItems],
  )

  useEffect(() => {
    keyHandler.current = {
      move: (delta) => focusProposal(document.activeElement as HTMLElement | null, delta),
      peek: () => focusProposal(document.activeElement as HTMLElement | null, 0),
      open: () => focusProposal(document.activeElement as HTMLElement | null, 0),
    }
    return () => {
      keyHandler.current = null
    }
  }, [focusProposal, keyHandler])

  useEffect(() => {
    if (view !== null) {
      onSummary(`${visibleItems.length} of ${view.total} undecided proposals`)
    }
  }, [onSummary, view, visibleItems.length])

  useEffect(() => {
    onChips(
      kindFilter === 'all'
        ? []
        : [
            {
              key: 'kind',
              label: `Kind: ${KIND_LABELS[kindFilter as ProposalKindView] ?? kindFilter}`,
              onRemove: () => setKindFilter('all'),
            },
          ],
    )
  }, [kindFilter, onChips])

  const onCardKeyDown = (event: KeyboardEvent<HTMLElement>, key: string): void => {
    const tag = (event.target as HTMLElement | null)?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
    const element = cardRefs.current.get(key)
    if (event.key === 'ArrowDown' || event.key === 'j') {
      event.preventDefault()
      focusProposal(element ?? null, 1)
    } else if (event.key === 'ArrowUp' || event.key === 'k') {
      event.preventDefault()
      focusProposal(element ?? null, -1)
    }
  }

  const localRefusal = (key: string, refusalValue: Refusal): void => {
    setRefusal({ key, scope: 'proposal', refusal: refusalValue })
  }

  const decide = async (
    proposal: ReviewProposalView,
    action: 'accept' | 'reject' | 'duplicate' | 'snooze',
  ): Promise<void> => {
    let named: string | undefined
    if (action === 'duplicate') {
      named = duplicateOf[proposal.key] ?? ''
      if (named === '') {
        localRefusal(proposal.key, {
          code: 'LOCAL_VALIDATION',
          message: `Marking ${proposal.key} as a duplicate names the proposal it duplicates.`,
          fix: 'Choose the proposal it duplicates, then mark it as a duplicate again',
          preserved: 'the proposal is unchanged and stays in the queue',
        })
        return
      }
    }
    setPendingKey(`decide:${proposal.key}:${action}`)
    try {
      const reason = action === 'reject' ? (rejectReasons[proposal.key] ?? '').trim() : ''
      const result = await api.decideProposal(proposal.key, {
        action,
        ...(named === undefined ? {} : { duplicateOf: named }),
        ...(reason === '' ? {} : { reason }),
      })
      setSessionDecided((count) => count + 1)
      setNotice(
        `${DECISION_LABELS[result.decision] ?? result.decision} recorded for ${proposal.key} as ${result.decidedBy} at ${result.decidedAt}. The decision is in the proposal cache and the event log.` +
          (result.createdFeatureIds !== undefined && result.createdFeatureIds.length > 0
            ? ` Recorded discovered feature${result.createdFeatureIds.length === 1 ? '' : 's'} ${result.createdFeatureIds.join(', ')}. Accepting features creates no port items and no board entries; migration units are derived when you select what moves.`
            : '') +
          (result.conformanceItemIds !== undefined && result.conformanceItemIds.length > 0
            ? ` Recorded conformance on ${result.conformanceItemIds.join(', ')}: no parity was set, no exception was approved, and nothing was marked Done.`
            : '') +
          (result.acceptedFlowIds !== undefined && result.acceptedFlowIds.length > 0
            ? ` Accepted flow${result.acceptedFlowIds.length === 1 ? '' : 's'} ${result.acceptedFlowIds.join(', ')} now appear in Flows.`
            : '') +
          advisorAttachNotice(
            result.advisorNotesAttached,
            result.advisorNotesSkipped,
            proposal.item,
          ) +
          criteriaDraftNotice(result.criteriaDrafted, result.criteriaSkipped),
      )
      await load('afterWrite')
      try {
        await onRefreshCounts?.()
      } catch {
        // The rail keeps its last counts; the decision notice stays on screen.
      }
    } catch (cause) {
      setRefusal({ key: proposal.key, scope: 'proposal', refusal: refusalOf(cause) })
    } finally {
      setPendingKey(null)
    }
  }

  const saveEdit = async (proposal: ReviewProposalView): Promise<void> => {
    const draft = editDrafts[proposal.key] ?? draftOf(proposal)
    const input: EditProposalInput = {}
    if (proposal.kind === 'ontology') {
      input.note = draft.note
      try {
        const types = JSON.parse(draft.typesText) as NonNullable<EditProposalInput['types']>
        const relations = JSON.parse(draft.relationsText) as NonNullable<
          EditProposalInput['relations']
        >
        input.types = types
        input.relations = relations
      } catch {
        localRefusal(proposal.key, {
          code: 'LOCAL_VALIDATION',
          message: 'The ontology terms and relations must be valid JSON before the edit can save.',
          fix: 'Fix the JSON, or cancel the edit',
          preserved: 'the proposal on disk is unchanged and your typed edit is kept',
        })
        return
      }
    } else {
      if (draft.title.trim() === '') {
        localRefusal(proposal.key, {
          code: 'LOCAL_VALIDATION',
          message: 'Give the proposal a title before saving the edit.',
          fix: 'Fill the title, then save the edit again',
          preserved: 'your typed edit is kept',
        })
        return
      }
      input.title = draft.title.trim()
      input.note = draft.note
    }
    setPendingKey(`edit:${proposal.key}`)
    try {
      await api.editProposal(proposal.key, input)
      setEditOpen((current) => ({ ...current, [proposal.key]: false }))
      setNotice(`Edit saved for ${proposal.key} as ${actingText}.`)
      await load('afterWrite')
    } catch (cause) {
      setRefusal({ key: proposal.key, scope: 'proposal', refusal: refusalOf(cause) })
    } finally {
      setPendingKey(null)
    }
  }

  const complete = async (key: string): Promise<void> => {
    setPendingKey(`complete:${key}`)
    try {
      const result = await api.completeProposal(key)
      setNotice(
        `Incomplete decision for ${key} completed (${result.completed.join(', ') || 'nothing missing'}). No second event was written.` +
          (result.createdFeatureIds !== undefined && result.createdFeatureIds.length > 0
            ? ` Recorded discovered feature${result.createdFeatureIds.length === 1 ? '' : 's'} ${result.createdFeatureIds.join(', ')}. Accepting features creates no port items and no board entries; migration units are derived when you select what moves.`
            : '') +
          advisorAttachNotice(result.advisorNotesAttached, result.advisorNotesSkipped, null) +
          criteriaDraftNotice(result.criteriaDrafted, result.criteriaSkipped),
      )
      await load('afterWrite')
      try {
        await onRefreshCounts?.()
      } catch {
        // The rail keeps its last counts; the completion notice stays on screen.
      }
    } catch (cause) {
      setRefusal({ key, scope: 'complete', refusal: refusalOf(cause) })
    } finally {
      setPendingKey(null)
    }
  }

  if (loadError !== null && view === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <ErrorPanel
          error={loadError}
          onRetry={() => void retry()}
          retrying={retrying}
          title="The review queue did not load"
        />
      </div>
    )
  }

  if (view === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <Skeleton rows={8} label="Loading the review queue" />
      </div>
    )
  }

  const decidedTotal = Math.max(view.decidedCount, sessionDecided)
  const firstRun = view.total === 0 && view.incomplete.length === 0 && advisorRows?.length === 0
  const kindOptions = [
    { value: 'all', label: 'All kinds' },
    ...KIND_ORDER.filter((kind) => view.remaining[kind] > 0).map((kind) => ({
      value: kind,
      label: `${KIND_LABELS[kind]} (${view.remaining[kind]})`,
    })),
  ]

  return (
    <div className="flex min-h-0 flex-col gap-4 px-6 py-5 max-[1000px]:px-4">
      <header className="flex flex-col gap-1">
        <p className="max-w-[72ch] text-body-sm text-muted">
          The owner decision queue for swarm proposals. Each proposal shows its content and evidence
          before any decision action.{' '}
          {actingIdentity.kind === 'owner'
            ? 'Acting as owner, the single-owner console identity: every decision records who acted and when, in the proposal cache and the event log.'
            : `Acting as ${actingText}${actingIdentity.validationOnly ? ', validation-only simulated actions in a validation workspace' : ''}: every decision records the actual identity, delegated authority when applicable and when. Final owner gates stay with the human owner.`}
        </p>
        {view.total === 0 && view.incomplete.length === 0 ? null : (
          <div>
            <Button onClick={() => void load('reread')} pending={retrying}>
              <Icon name="refresh" />
              Re-read queue
            </Button>
          </div>
        )}
      </header>

      {needsReread ? (
        <section
          aria-label="Queue may be stale"
          className="flex flex-wrap items-center gap-2 rounded-card border border-rule-strong bg-surface-2 px-3 py-2"
        >
          <Icon name="alert" className="text-text" />
          <p className="text-body-sm text-text">
            The graph is stale, so this queue may be out of date. Re-read the queue before deciding:
            decision actions stay disabled until the re-read lands.
          </p>
          <Button
            aria-label="Re-read queue before deciding"
            onClick={() => void load('reread')}
            pending={retrying}
          >
            <Icon name="refresh" />
            Re-read queue before deciding
          </Button>
        </section>
      ) : null}

      {reloadError === null ? null : (
        <section
          aria-label="Re-read failed"
          className="flex flex-wrap items-center gap-2 rounded-card border border-bad bg-surface px-3 py-2"
        >
          <Icon name="alert" className="text-bad" />
          <p className="text-body-sm text-text">
            Could not re-read the queue ({reloadError.message}). The undecided proposals on screen
            are preserved from the last successful read.
          </p>
          <Button onClick={() => void retry()} pending={retrying}>
            <Icon name="refresh" />
            Re-read queue
          </Button>
        </section>
      )}

      {notice === null ? null : (
        <p role="status" className="text-body-sm text-text-2">
          {notice}
        </p>
      )}

      <section aria-labelledby="review-advisor-index" className="flex flex-col gap-2">
        <h2 id="review-advisor-index" className="text-body font-semibold text-text">
          Advisor note index
        </h2>
        <p className="max-w-[72ch] text-body-sm text-muted">
          Pending advisor notes the criteria gate blocks on, in board order, enriched through the
          item read route. Accepting an advisor proposal here attaches its notes to the item
          criteria when criteria already exist (and the accept notice says when nothing attached);
          each entry routes to the proof detail criteria section, where the note is converted or
          waived.
        </p>
        {advisorError !== null ? (
          <div role="alert" className="rounded-card border border-bad bg-surface px-3 py-2">
            <p className="text-body-sm text-text">
              The advisor note index did not load ({advisorError.message}). The proposal queue below
              is unaffected.
            </p>
            <p className="font-mono text-body-sm text-text">{advisorError.code}</p>
          </div>
        ) : advisorRows === null ? (
          <Skeleton rows={2} label="Loading the advisor note index" />
        ) : advisorRows.length === 0 ? (
          <p className="text-body-sm text-muted">
            No pending advisor notes: every advisor note is converted or waived, or the criteria
            gate blocks for other reasons only.
          </p>
        ) : (
          <ul className="flex list-none flex-col gap-1.5 p-0">
            {advisorRows.map((row) => (
              <li
                key={`${row.itemId}:${row.noteId}`}
                data-review-advisor={row.noteId}
                className="flex flex-wrap items-center gap-2 rounded-control border border-rule bg-surface px-3 py-2"
              >
                <Icon name="review" />
                <span className="font-mono text-body-sm text-text">{row.itemId}</span>
                <span className="text-body-sm text-text">{row.itemTitle}</span>
                <span className="text-body-sm text-text">
                  <span className="font-mono">{row.noteId}</span>: {row.noteText}
                </span>
                <Chip>Disposition: pending</Chip>
                <span className="text-caption text-muted">
                  Neither converted nor waived, at criteria revision{' '}
                  {row.criteriaRevision ?? '(none)'}.
                </span>
                {row.evidence.length === 0 ? null : (
                  <span className="text-caption text-muted">
                    Evidence: {row.evidence.join(', ')}
                  </span>
                )}
                <span className="sr-only">Gate blocker: {row.blocker}</span>
                <Button
                  aria-label={`Open proof detail criteria for ${row.itemId} note ${row.noteId}`}
                  onClick={() => onOpenProof(row.itemId)}
                >
                  <Icon name="convert" />
                  Open proof detail criteria for {row.itemId}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {view.incomplete.length === 0 ? null : (
        <section aria-labelledby="review-incomplete" className="flex flex-col gap-2">
          <h2 id="review-incomplete" className="text-body font-semibold text-text">
            Incomplete recorded decisions
          </h2>
          <p className="max-w-[72ch] text-body-sm text-muted">
            These decisions are in the event log but their files were not all written. Completing
            one writes the missing files from the log and writes no second event.
          </p>
          <ul className="flex list-none flex-col gap-1.5 p-0">
            {view.incomplete.map((entry) => (
              <li
                key={entry.key}
                className="flex flex-wrap items-center gap-2 rounded-control border border-rule bg-surface px-3 py-2"
              >
                <Icon name="alert" className="text-text" />
                <span className="font-mono text-body-sm text-text">{entry.key}</span>
                <ProvenanceChip
                  provenance={entry.decision === 'accepted' ? 'confirmed' : 'proposed'}
                />
                <span className="text-body-sm text-text">
                  Decision recorded: {DECISION_LABELS[entry.decision] ?? entry.decision}. Missing:{' '}
                  {entry.missing.join(', ')}.
                </span>
                {refusal !== null && refusal.scope === 'complete' && refusal.key === entry.key ? (
                  <span className="w-full">
                    <RefusalPanel
                      refusal={refusal.refusal}
                      title="Completing the decision was refused"
                    />
                  </span>
                ) : null}
                <Button
                  pending={pendingKey === `complete:${entry.key}`}
                  disabled={needsReread}
                  aria-label={`Complete decision for ${entry.key}`}
                  onClick={() => void complete(entry.key)}
                >
                  <Icon name="check" />
                  Complete decision for {entry.key}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-labelledby="review-queue" className="flex flex-col gap-3">
        <h2 id="review-queue" className="text-body font-semibold text-text">
          Proposal queue ({view.total} undecided)
        </h2>
        {view.total === 0 && view.incomplete.length === 0 ? (
          decidedTotal > 0 ? (
            <FirstRunEmptyState
              title="No undecided proposals"
              description={`Every proposal in the cache has a recorded decision (${decidedTotal} decided). New swarm proposals land here when a run writes them to the proposal cache.`}
              action={{ label: 'Re-read the queue', onClick: () => void load('reread') }}
            />
          ) : firstRun ? (
            <FirstRunEmptyState
              title="Nothing to review yet"
              description={
                'Swarm proposals land here when a run writes them to the proposal cache, and pending advisor notes land in the index above. Decide each proposal once, from its content and evidence.' +
                (boardItemCount === 0 && noPortItemsSentence(status) !== null
                  ? ` ${noPortItemsSentence(status)} Seed items from Tier 0 capabilities on the Items screen.`
                  : '')
              }
              action={{ label: 'Re-read the queue', onClick: () => void load('reread') }}
            />
          ) : (
            <p className="text-body-sm text-muted">
              No proposals are waiting. Proposals land here when a swarm run writes them to the
              proposal cache.
            </p>
          )
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <Select
                label="Proposal kind"
                value={kindFilter}
                options={kindOptions}
                onChange={setKindFilter}
              />
              <p className="flex flex-wrap items-center gap-1.5 text-caption text-muted">
                Remaining by kind:
                {KIND_ORDER.map((kind) => (
                  <Chip key={kind} muted={view.remaining[kind] === 0}>
                    {KIND_LABELS[kind]} {view.remaining[kind]}
                  </Chip>
                ))}
              </p>
            </div>
            {visibleItems.length === 0 ? (
              <NoResultsEmptyState
                title={`No ${KIND_LABELS[kindFilter as ProposalKindView] ?? kindFilter} proposals match this filter`}
                description={`Kind filter: ${KIND_LABELS[kindFilter as ProposalKindView] ?? kindFilter}. ${view.total} undecided ${view.total === 1 ? 'proposal exists' : 'proposals exist'} without this filter.`}
                onClear={() => setKindFilter('all')}
              />
            ) : (
              <ul className="flex list-none flex-col gap-3 p-0">
                {visibleItems.map((proposal) => (
                  <ProposalCard
                    key={proposal.key}
                    proposal={proposal}
                    others={visibleItems.filter((item) => item.key !== proposal.key)}
                    pendingKey={pendingKey}
                    needsReread={needsReread}
                    duplicateValue={duplicateOf[proposal.key] ?? ''}
                    rejectReason={rejectReasons[proposal.key] ?? ''}
                    editIsOpen={editOpen[proposal.key] === true}
                    draft={editDrafts[proposal.key] ?? draftOf(proposal)}
                    refusal={
                      refusal !== null &&
                      refusal.scope === 'proposal' &&
                      refusal.key === proposal.key
                        ? refusal.refusal
                        : null
                    }
                    registerRef={(element) => {
                      if (element === null) cardRefs.current.delete(proposal.key)
                      else cardRefs.current.set(proposal.key, element)
                    }}
                    onCardKeyDown={onCardKeyDown}
                    onDuplicate={(value) =>
                      setDuplicateOf((current) => ({ ...current, [proposal.key]: value }))
                    }
                    onRejectReason={(value) =>
                      setRejectReasons((current) => ({ ...current, [proposal.key]: value }))
                    }
                    onToggleEdit={() => {
                      setEditDrafts((current) =>
                        current[proposal.key] === undefined
                          ? { ...current, [proposal.key]: draftOf(proposal) }
                          : current,
                      )
                      setEditOpen((current) => ({
                        ...current,
                        [proposal.key]: current[proposal.key] !== true,
                      }))
                    }}
                    onDraft={(draft) =>
                      setEditDrafts((current) => ({ ...current, [proposal.key]: draft }))
                    }
                    onDecide={(action) => void decide(proposal, action)}
                    onSaveEdit={() => void saveEdit(proposal)}
                  />
                ))}
              </ul>
            )}
          </>
        )}
        <p className="text-caption text-muted">
          Tab reaches every decision in reading order, after the evidence. Arrow keys or j and k
          move between proposals.
        </p>
      </section>
    </div>
  )
}

interface MappingConformanceView {
  tier: string
  outcome: string
  sourcePointer: string
  targetPointer?: string | undefined
  rationale?: string | undefined
  inapplicability?: { basis: string; evidence: string[] } | undefined
  evidence: string[]
}

interface MappingContentView {
  itemId: string
  conformance: MappingConformanceView[]
  exceptions?: Array<{
    tier: string
    sourceBehaviour: string
    targetDifference: string
    reason: string
  }>
  trackedBy?: Array<{ number: number; kind: string }>
  flows?: Array<{ id: string; name: string; steps: Array<{ index: number; text: string }> }>
}

/** The mapping content of a ports_to proposal, or null for every other shape. */
function mappingContentOf(proposal: ReviewProposalView): MappingContentView | null {
  if (proposal.kind !== 'ports_to') return null
  const content = proposal.content as MappingContentView | null
  if (content === null || !Array.isArray(content.conformance)) return null
  return content
}

/**
 * The source-versus-target summary for a cross-mapping proposal (ticket #18):
 * the old side on the left, the new side on the right, per tier, with the
 * exceptions, ticket hints and proposed flows the decision applies. Copy
 * stays honest: accepting records conformance only.
 */
function mappingEntryIsLegacy(content: MappingContentView, entry: MappingConformanceView): boolean {
  return (
    entry.outcome === 'excepted' &&
    (content.exceptions ?? []).some(
      (exception) => exception.tier === entry.tier && isLegacyExtractionGapException(exception),
    )
  )
}

function MappingSummary({ content }: { content: MappingContentView }) {
  return (
    <div className="flex flex-col gap-2" data-mapping-summary={content.itemId}>
      <div className="grid grid-cols-1 gap-2 min-[720px]:grid-cols-2">
        <div className="rounded-control border border-rule bg-surface-2 px-2 py-1">
          <p className="text-body-sm font-semibold text-text">Source (old item {content.itemId})</p>
          {content.conformance.map((entry) => {
            const legacy = mappingEntryIsLegacy(content, entry)
            return (
              <p key={entry.tier} className="text-body-sm break-words text-text-2">
                {entry.tier} ({entry.outcome}
                {legacy ? ', legacy extraction gap' : ''}): {entry.sourcePointer}
                {entry.rationale === undefined ? null : (
                  <span className="text-caption text-muted"> Rationale: {entry.rationale}</span>
                )}
                {entry.inapplicability === undefined ? null : (
                  <span className="text-caption text-muted">
                    {' '}
                    Inapplicability: {entry.inapplicability.basis} (
                    {entry.inapplicability.evidence.join(', ')})
                  </span>
                )}
                <span className="text-caption text-muted">
                  {' '}
                  Evidence: {entry.evidence.join(', ')}
                </span>
              </p>
            )
          })}
        </div>
        <div className="rounded-control border border-rule bg-surface-2 px-2 py-1">
          <p className="text-body-sm font-semibold text-text">Target (new item)</p>
          {content.conformance.map((entry) => {
            const legacy = mappingEntryIsLegacy(content, entry)
            return (
              <p key={entry.tier} className="text-body-sm break-words text-text-2">
                {entry.tier} ({entry.outcome}
                {legacy ? ', legacy extraction gap' : ''}):{' '}
                {entry.targetPointer ?? 'no target pointer recorded'}
              </p>
            )
          })}
        </div>
      </div>
      {content.conformance.some((entry) => mappingEntryIsLegacy(content, entry)) ? (
        <p className="text-body-sm text-bad">
          Legacy extraction gaps: stored `excepted` outcomes from earlier records are kept readable
          and labelled legacy, never reclassified, and they do not pass as complete capability
          conformance or approved exceptions.
        </p>
      ) : null}
      {(content.exceptions ?? []).map((exception) => (
        <p
          key={`${exception.tier}:${exception.targetDifference}`}
          className="text-body-sm text-text-2"
        >
          <span className="font-semibold">Exception ({exception.tier}):</span>{' '}
          {exception.sourceBehaviour} to {exception.targetDifference} because {exception.reason}.
          Accepting records this exception on the item unapproved: owner approval happens on the
          proof detail, acceptance alone approves no exception, and nothing is marked Done.
        </p>
      ))}
      {(content.trackedBy ?? []).map((hint) => (
        <p key={`${hint.kind}:${hint.number}`} className="text-body-sm text-text-2">
          Tracked-by hint: {hint.kind} #{hint.number} (a hint only, until accepted)
        </p>
      ))}
      {(content.flows ?? []).map((flow) => (
        <div key={flow.id} className="flex flex-col gap-0.5">
          <p className="text-body-sm font-semibold text-text">
            Proposed flow: {flow.name} (source behaviour only)
          </p>
          {flow.steps.map((step) => (
            <p key={step.index} className="text-body-sm break-words text-text-2">
              Step {step.index}: {step.text}
            </p>
          ))}
        </div>
      ))}
    </div>
  )
}

function ProposalCard({
  proposal,
  others,
  pendingKey,
  needsReread,
  duplicateValue,
  rejectReason,
  editIsOpen,
  draft,
  refusal,
  registerRef,
  onCardKeyDown,
  onDuplicate,
  onRejectReason,
  onToggleEdit,
  onDraft,
  onDecide,
  onSaveEdit,
}: {
  proposal: ReviewProposalView
  others: ReviewProposalView[]
  pendingKey: string | null
  needsReread: boolean
  duplicateValue: string
  rejectReason: string
  editIsOpen: boolean
  draft: EditDraft
  refusal: Refusal | null
  registerRef(element: HTMLElement | null): void
  onCardKeyDown(event: KeyboardEvent<HTMLElement>, key: string): void
  onDuplicate(value: string): void
  onRejectReason(value: string): void
  onToggleEdit(): void
  onDraft(draft: EditDraft): void
  onDecide(action: 'accept' | 'reject' | 'duplicate' | 'snooze'): void
  onSaveEdit(): void
}) {
  const lines = contentLines(proposal)
  const isOntology = proposal.kind === 'ontology'
  return (
    <li
      tabIndex={-1}
      data-review-proposal={proposal.key}
      aria-label={`${proposal.key}: ${proposal.title}`}
      ref={registerRef}
      onKeyDown={(event) => onCardKeyDown(event, proposal.key)}
      className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3 focus-visible:border-text"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-body font-semibold text-text">{proposal.title}</span>
        <ProvenanceChip provenance="proposed" />
        <Chip>{KIND_LABELS[proposal.kind]}</Chip>
        <span className="font-mono text-caption text-muted">{proposal.key}</span>
        <span className="text-caption text-muted">
          Decision: Pending. Created {proposal.createdAt}.
        </span>
        {proposal.item === null ? null : (
          <span className="text-caption text-muted">Item {proposal.item}</span>
        )}
        {proposal.confidence === null ? null : (
          <span className="text-caption text-muted">Confidence {proposal.confidence}</span>
        )}
      </div>

      {/* Evidence first, before any decision action (the advisor hold point). */}
      <div className="flex flex-col gap-1.5">
        <p className="text-body-sm text-text">
          <span className="font-semibold">Rationale:</span> {proposal.rationale}
        </p>
        <div className="flex flex-col gap-0.5">
          <p className="text-body-sm font-semibold text-text">Content</p>
          {mappingContentOf(proposal) === null ? (
            lines.map((line) => (
              <p key={line} className="text-body-sm break-words whitespace-pre-wrap text-text-2">
                {line}
              </p>
            ))
          ) : (
            <MappingSummary content={mappingContentOf(proposal) as MappingContentView} />
          )}
        </div>
        <p className="text-body-sm break-words text-text-2">
          <span className="font-semibold">Source evidence:</span>{' '}
          {proposal.sourceEvidence.join(', ')}
        </p>
        {proposal.targetEvidence.length === 0 ? null : (
          <p className="text-body-sm break-words text-text-2">
            <span className="font-semibold">Target evidence:</span>{' '}
            {proposal.targetEvidence.join(', ')}
          </p>
        )}
        {proposal.sourceExcerpts.length === 0 ? null : (
          <div className="flex flex-col gap-0.5">
            <p className="text-body-sm font-semibold text-text">Source excerpts</p>
            {proposal.sourceExcerpts.map((excerpt) => (
              <p
                key={excerpt}
                className="rounded-control border border-rule bg-surface-2 px-2 py-1 font-mono text-caption break-words whitespace-pre-wrap text-text-2"
              >
                {excerpt}
              </p>
            ))}
          </div>
        )}
        {proposal.targetExcerpts.length === 0 ? null : (
          <div className="flex flex-col gap-0.5">
            <p className="text-body-sm font-semibold text-text">Target excerpts</p>
            {proposal.targetExcerpts.map((excerpt) => (
              <p
                key={excerpt}
                className="rounded-control border border-rule bg-surface-2 px-2 py-1 font-mono text-caption break-words whitespace-pre-wrap text-text-2"
              >
                {excerpt}
              </p>
            ))}
          </div>
        )}
        {proposal.note === null ? null : (
          <p className="text-body-sm text-text-2">
            <span className="font-semibold">Owner note:</span> {proposal.note}
          </p>
        )}
      </div>

      {refusal === null ? null : (
        <RefusalPanel refusal={refusal} title="The proposal action was refused" />
      )}

      {editIsOpen ? (
        <div className="flex flex-col gap-2 rounded-control border border-rule bg-surface-2 px-3 py-2">
          <h3 className="text-body-sm font-semibold text-text">
            Edit proposal {proposal.key} before deciding
          </h3>
          {isOntology ? (
            <>
              <p className="text-caption text-muted">
                An ontology proposal edits its note, types and relations. Saving validates the whole
                proposal again; a refused save keeps your typed edit.
              </p>
              <Textarea
                label={`Note for proposal ${proposal.key}`}
                value={draft.note}
                onChange={(value) => onDraft({ ...draft, note: value })}
                rows={2}
              />
              <Textarea
                label={`Types JSON for proposal ${proposal.key}`}
                value={draft.typesText}
                onChange={(value) => onDraft({ ...draft, typesText: value })}
                rows={3}
              />
              <Textarea
                label={`Relations JSON for proposal ${proposal.key}`}
                value={draft.relationsText}
                onChange={(value) => onDraft({ ...draft, relationsText: value })}
                rows={3}
              />
            </>
          ) : (
            <>
              <TextInput
                label={`Title for proposal ${proposal.key}`}
                value={draft.title}
                onChange={(value) => onDraft({ ...draft, title: value })}
              />
              <Textarea
                label={`Note for proposal ${proposal.key}`}
                value={draft.note}
                onChange={(value) => onDraft({ ...draft, note: value })}
                rows={2}
              />
            </>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              pending={pendingKey === `edit:${proposal.key}`}
              disabled={needsReread}
              aria-label={`Save edit for proposal ${proposal.key}`}
              onClick={onSaveEdit}
            >
              Save proposal edit
            </Button>
            <Button onClick={onToggleEdit}>Cancel edit</Button>
          </div>
        </div>
      ) : null}

      <TextInput
        label={`Rejection reason for proposal ${proposal.key} (optional)`}
        value={rejectReason}
        onChange={onRejectReason}
      />
      <div className="flex flex-wrap items-start gap-2 border-t border-rule pt-2">
        <Button
          variant="primary"
          pending={pendingKey === `decide:${proposal.key}:accept`}
          disabled={needsReread}
          aria-label={`Accept proposal ${proposal.key}`}
          onClick={() => onDecide('accept')}
        >
          <Icon name="check" />
          Accept proposal
        </Button>
        <Button
          pending={pendingKey === `decide:${proposal.key}:reject`}
          disabled={needsReread}
          aria-label={`Reject proposal ${proposal.key}`}
          onClick={() => onDecide('reject')}
        >
          <Icon name="fail" />
          Reject proposal
        </Button>
        <Button
          pending={pendingKey === `decide:${proposal.key}:snooze`}
          disabled={needsReread}
          aria-label={`Snooze proposal ${proposal.key}`}
          onClick={() => onDecide('snooze')}
        >
          <Icon name="clock" />
          Snooze proposal
        </Button>
        <span className="inline-flex flex-wrap items-start gap-2">
          <Select
            label={`Duplicate target for proposal ${proposal.key}`}
            value={duplicateValue}
            options={[
              { value: '', label: 'Choose a proposal' },
              ...others.map((other) => ({ value: other.key, label: other.key })),
            ]}
            onChange={onDuplicate}
          />
          <Button
            pending={pendingKey === `decide:${proposal.key}:duplicate`}
            disabled={needsReread}
            aria-label={`Mark proposal ${proposal.key} as duplicate`}
            onClick={() => onDecide('duplicate')}
          >
            <Icon name="convert" />
            Mark as duplicate
          </Button>
        </span>
        <Button
          disabled={needsReread}
          aria-label={`Edit proposal ${proposal.key}`}
          aria-expanded={editIsOpen}
          onClick={onToggleEdit}
        >
          Edit proposal
        </Button>
      </div>
      {needsReread ? (
        <p className="text-caption text-muted">
          Decisions are disabled until the queue is re-read above.
        </p>
      ) : null}
    </li>
  )
}

function RefusalPanel({ refusal, title }: { refusal: Refusal; title: string }) {
  return (
    <div
      role="alert"
      className="flex flex-col gap-1 rounded-card border border-bad bg-surface px-3 py-3"
    >
      <h3 className="flex items-center gap-2 text-body-sm font-semibold text-text">
        <Icon name="alert" className="text-bad" />
        {title}
      </h3>
      <p className="text-body-sm break-words text-text">{refusal.message}</p>
      {refusal.why === undefined ? null : (
        <p className="text-body-sm text-text-2">Why: {refusal.why}</p>
      )}
      {refusal.fix === undefined ? null : (
        <p className="text-body-sm text-text-2">What to do: {refusal.fix}</p>
      )}
      {refusal.preserved === undefined ? null : (
        <p className="text-body-sm text-muted">Preserved: {refusal.preserved}</p>
      )}
      <p className="font-mono text-body-sm text-text">{refusal.code}</p>
    </div>
  )
}
