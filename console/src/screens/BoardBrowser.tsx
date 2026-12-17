import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react'
import type { Parity } from '../../../src/shared/contracts.ts'
import { type ApiError, ApiError as ApiErrorClass } from '../api/client.ts'
import type { BoardCard, BoardView } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { FirstRunEmptyState } from '../kit/FirstRunEmptyState.tsx'
import { Icon } from '../kit/Icon.tsx'
import { ParityBadge } from '../kit/ParityBadge.tsx'
import { Select } from '../kit/Select.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { noPortItemsSentence } from './no-items-empty.ts'

/**
 * The board once a build exists (ticket #72): kanban columns by derived
 * state, never by hand. Cards show the derived board column only (its
 * heading and reason): the engine-derived lifecycle status is never shown
 * on this surface, so no card renames a lifecycle status to a column name
 * or the reverse. There is no drag and no status setter here: a card
 * moves only when its queue assignment, proof record or criteria gate
 * changes. Since ticket #96 a card carries no gate action: its one action
 * opens the proof detail full-screen route, where the evidence is read
 * first and the digest-guarded gate actions live. Cards are keyboard
 * reachable: Tab reaches each card's proof detail link, and the arrow
 * keys (or j and k) move between cards.
 */
export function BoardBrowser(props: ScreenProps) {
  const {
    api,
    status,
    keyHandler,
    graphVersion,
    startBuild,
    onSummary,
    onChips,
    onOpenProof,
    onNavigate,
  } = props
  const [view, setView] = useState<BoardView | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [area, setArea] = useState('all')
  const cardRefs = useRef(new Map<string, HTMLElement>())

  const load = useCallback(async (): Promise<void> => {
    try {
      setView(await api.board())
      setError(null)
    } catch (cause) {
      setError(cause instanceof ApiErrorClass ? cause : (cause as ApiError))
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

  const cards = (view?.cards ?? []).filter((card) => area === 'all' || card.area === area)
  // Visual order (column by column), which is the order the eye and Tab meet.
  const orderedCards =
    view?.columns.flatMap((column) =>
      column.cards.filter((card) => area === 'all' || card.area === area),
    ) ?? []

  const focusCard = useCallback(
    (from: HTMLElement | null, delta: number): void => {
      const elements = orderedCards
        .map((card) => cardRefs.current.get(card.itemId))
        .filter((element): element is HTMLElement => element !== undefined)
      if (elements.length === 0) return
      const current = from === null ? -1 : elements.indexOf(from)
      const next =
        current < 0
          ? elements[0]
          : elements[Math.min(elements.length - 1, Math.max(0, current + delta))]
      next?.focus()
    },
    [orderedCards],
  )

  useEffect(() => {
    keyHandler.current = {
      move: (delta) => focusCard(document.activeElement as HTMLElement | null, delta),
      peek: () => focusCard(document.activeElement as HTMLElement | null, 0),
      open: () => focusCard(document.activeElement as HTMLElement | null, 0),
    }
    return () => {
      keyHandler.current = null
    }
  }, [focusCard, keyHandler])

  useEffect(() => {
    if (view !== null) onSummary(`${cards.length} of ${view.cards.length} cards`)
  }, [cards.length, onSummary, view])

  useEffect(() => {
    onChips(
      area === 'all'
        ? []
        : [{ key: 'area', label: `Area: ${area}`, onRemove: () => setArea('all') }],
    )
  }, [area, onChips])

  const onCardKeyDown = (event: KeyboardEvent<HTMLElement>, cardId: string): void => {
    const element = cardRefs.current.get(cardId)
    if (event.key === 'ArrowDown' || event.key === 'j') {
      event.preventDefault()
      focusCard(element ?? null, 1)
    } else if (event.key === 'ArrowUp' || event.key === 'k') {
      event.preventDefault()
      focusCard(element ?? null, -1)
    }
  }

  if (error !== null && view === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <ErrorPanel
          error={error}
          onRetry={() => void retry()}
          retrying={retrying}
          title="This view did not load"
        />
      </div>
    )
  }

  if (view === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <Skeleton rows={8} label="Loading the board" />
      </div>
    )
  }

  if (view.cards.length === 0) {
    const builtSentence = noPortItemsSentence(status)
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        {builtSentence !== null ? (
          <FirstRunEmptyState
            title="No cards yet"
            description={`${builtSentence} Seed items from Tier 0 capabilities on the Items screen, and their cards appear here.`}
            action={{ label: 'Open Items', onClick: () => onNavigate('items') }}
          />
        ) : (
          <FirstRunEmptyState
            title="No cards yet"
            description="Cards appear when port items exist. Build the graph to mine them."
            action={{ label: 'Build the graph', onClick: startBuild }}
          />
        )}
      </div>
    )
  }

  const areaOptions = [
    { value: 'all', label: 'All areas' },
    ...view.areas.map((name) => ({ value: name, label: name })),
  ]

  return (
    <div className="flex min-h-0 flex-col gap-3 px-6 py-5 max-[1000px]:px-4">
      {status?.stale === true ? (
        <p className="flex flex-wrap items-center gap-2 rounded-card border border-rule-strong bg-surface-2 px-3 py-2 text-body-sm text-text-2">
          <Icon name="alert" className="text-text" />
          The graph is stale, so derived board columns may be out of date.
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Select label="Area" value={area} options={areaOptions} onChange={setArea} />
        <p className="max-w-[52ch] text-body-sm text-muted">
          Board columns are a derived projection from queue, proof and criteria state; they are
          never stored. No gate action can be taken from a card: open a card's proof detail to read
          the evidence first and take the owner gates there.
        </p>
      </div>
      <div className="flex items-start gap-3 overflow-x-auto pb-2">
        {view.columns.map((column) => {
          const columnCards = column.cards.filter((card) => area === 'all' || card.area === area)
          return (
            <section
              key={column.id}
              aria-label={`${column.label} (${columnCards.length})`}
              className="min-h-32 w-72 flex-none rounded-card border border-rule bg-surface"
            >
              <h2 className="flex min-h-10 items-center gap-2 border-b border-rule px-3 text-body-sm font-semibold text-text">
                {column.label}
                <span className="ml-auto font-mono text-muted">{columnCards.length}</span>
              </h2>
              <div className="flex flex-col gap-2 p-2">
                {columnCards.length === 0 ? (
                  <p className="px-1 py-2 text-body-sm text-muted">
                    {area === 'all'
                      ? 'No item here'
                      : `No item is ${column.label} in area ${area}.`}
                  </p>
                ) : (
                  columnCards.map((card) => (
                    <BoardCardView
                      key={card.itemId}
                      card={card}
                      registerRef={(element) => {
                        if (element === null) cardRefs.current.delete(card.itemId)
                        else cardRefs.current.set(card.itemId, element)
                      }}
                      onKeyDown={onCardKeyDown}
                      onOpenProof={onOpenProof}
                    />
                  ))
                )}
              </div>
            </section>
          )
        })}
      </div>
      <p className="text-caption text-muted">
        Arrow keys or j and k move between cards. Tab reaches each card's proof detail link.
      </p>
    </div>
  )
}

function BoardCardView({
  card,
  registerRef,
  onKeyDown,
  onOpenProof,
}: {
  card: BoardCard
  registerRef(element: HTMLElement | null): void
  onKeyDown(event: KeyboardEvent<HTMLElement>, cardId: string): void
  onOpenProof(itemId: string): void
}) {
  return (
    <article
      tabIndex={-1}
      data-board-card={card.itemId}
      aria-label={`${card.itemId}: ${card.title}`}
      ref={registerRef}
      onKeyDown={(event) => onKeyDown(event, card.itemId)}
      className="flex flex-col gap-1.5 rounded-control border border-rule bg-surface-2 p-2.5 focus-visible:border-text"
    >
      <span className="text-body-sm font-semibold text-text" title={card.title}>
        {card.title}
      </span>
      <span className="flex flex-wrap items-center gap-1.5 text-caption text-muted">
        <span className="font-mono">{card.itemId}</span>
        <ParityBadge parity={card.parity as Parity} />
      </span>
      {card.validationOnly === true ? (
        <p className="text-caption text-bad" data-validation-only="true">
          Validation-only simulation: this card and its evidence never qualify production Done.
        </p>
      ) : null}
      <p className="text-body-sm text-text-2">{card.columnReason}</p>
      <p className="text-caption text-muted">
        {card.assignee === null ? 'Not assigned' : `Assignee ${card.assignee}`}
        {card.tickets.length === 0
          ? ''
          : ` · Tickets ${card.tickets.map((ticket) => `#${ticket.number}`).join(', ')}`}
      </p>
      {card.independentAcceptance === null || card.independentAcceptance === undefined ? null : (
        <p className="text-caption text-muted">
          Independent acceptance {card.independentAcceptance.results.outcome}: suite{' '}
          {card.independentAcceptance.suite.suiteId} v{card.independentAcceptance.suite.version},
          verifier {card.independentAcceptance.verifier.identityId}, references{' '}
          {card.independentAcceptance.sourceEquivalence}
          {card.independentAcceptance.validationOnly === true
            ? ' (validation-only simulation)'
            : ''}
        </p>
      )}
      {card.exceptionCount === 0 ? null : (
        <p className="text-caption text-muted">
          Exceptions {card.exceptionCount} ({card.unapprovedExceptionCount} unapproved)
        </p>
      )}
      {card.absorption === null || card.absorption === undefined ? null : (
        <p className="text-caption break-words text-muted">
          Absorbed by {card.absorption.absorbingItemId}: {card.absorption.coveredCount} covered,{' '}
          {card.absorption.unresolvedCount} unresolved
          {card.absorption.disposed
            ? ', disposed'
            : card.absorption.complete
              ? ', disposal pending'
              : ', incomplete'}
          {card.absorption.blockers.length === 0 ? '' : ` (${card.absorption.blockers.join('; ')})`}
        </p>
      )}
      {card.blockers.length === 0 ? null : (
        <ul className="flex list-none flex-col gap-1 p-0">
          {card.blockers.map((blocker) => (
            <li key={blocker} className="text-body-sm break-words text-bad" title={blocker}>
              {blocker}
            </li>
          ))}
        </ul>
      )}
      {card.ownerConfirmation === null ? null : (
        <p className="text-caption text-muted">
          Confirmed by {card.ownerConfirmation.by} at {card.ownerConfirmation.at}
        </p>
      )}
      <div className="flex flex-wrap gap-1.5">
        <Button
          aria-label={`Open proof detail for ${card.itemId}`}
          onClick={() => onOpenProof(card.itemId)}
        >
          <Icon name="shield" />
          Open proof detail
        </Button>
      </div>
    </article>
  )
}
