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

/** The owner identity the single-owner console records on gate actions. */
const OWNER = 'owner'

/**
 * The board once a build exists (ticket #72): kanban columns by derived
 * state, never by hand. Cards show the derived board column only (its
 * heading and reason): the engine-derived lifecycle status is never shown
 * on this surface, so no card renames a lifecycle status to a column name
 * or the reverse. There is no drag and no status setter here: a card
 * moves only when its queue assignment, proof record or criteria gate
 * changes, and the only actions on a card are the owner gates (approve an
 * exception, approve a leanness breach, confirm done), each recorded with
 * who and when. Cards are keyboard reachable: Tab moves through the
 * actions, and the arrow keys (or j and k) move between cards.
 */
export function BoardBrowser(props: ScreenProps) {
  const { api, status, keyHandler, graphVersion, startBuild, onSummary, onChips } = props
  const [view, setView] = useState<BoardView | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [area, setArea] = useState('all')
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [cardErrors, setCardErrors] = useState<Record<string, string>>({})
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

  const runAction = async (
    key: string,
    card: BoardCard,
    action: () => Promise<unknown>,
  ): Promise<void> => {
    setPendingKey(key)
    try {
      await action()
      setCardErrors((current) => {
        const next = { ...current }
        delete next[card.itemId]
        return next
      })
      await load()
    } catch (cause) {
      const failure = cause instanceof ApiErrorClass ? cause : undefined
      setCardErrors((current) => ({
        ...current,
        [card.itemId]:
          failure === undefined
            ? 'The owner action did not run. Retry the action from the card.'
            : `${failure.message} (${failure.code})`,
      }))
    } finally {
      setPendingKey(null)
    }
  }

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
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <FirstRunEmptyState
          title="No cards yet"
          description="Cards appear when port items exist. Build the graph to mine them."
          action={{ label: 'Build the graph', onClick: startBuild }}
        />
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
          never stored. The owner gates below are the only actions that move proof toward done.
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
                      api={api}
                      card={card}
                      error={cardErrors[card.itemId]}
                      pendingKey={pendingKey}
                      registerRef={(element) => {
                        if (element === null) cardRefs.current.delete(card.itemId)
                        else cardRefs.current.set(card.itemId, element)
                      }}
                      onKeyDown={onCardKeyDown}
                      onAction={(key, actionCard, action) =>
                        void runAction(key, actionCard, action)
                      }
                    />
                  ))
                )}
              </div>
            </section>
          )
        })}
      </div>
      <p className="text-caption text-muted">
        Arrow keys or j and k move between cards. Tab reaches each owner action.
      </p>
    </div>
  )
}

function BoardCardView({
  api,
  card,
  error,
  pendingKey,
  registerRef,
  onKeyDown,
  onAction,
}: {
  api: ScreenProps['api']
  card: BoardCard
  error: string | undefined
  pendingKey: string | null
  registerRef(element: HTMLElement | null): void
  onKeyDown(event: KeyboardEvent<HTMLElement>, cardId: string): void
  onAction(key: string, card: BoardCard, action: () => Promise<unknown>): void
}) {
  const unapproved = card.exceptions.filter((exception) => exception.approver === undefined)
  const leannessBreached =
    card.leanness !== null &&
    card.leanness.singleUseHelpers.length > 0 &&
    card.leanness.breachApprover === undefined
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
      <p className="text-body-sm text-text-2">{card.columnReason}</p>
      <p className="text-caption text-muted">
        {card.assignee === null ? 'Not assigned' : `Assignee ${card.assignee}`}
        {card.tickets.length === 0
          ? ''
          : ` · Tickets ${card.tickets.map((ticket) => `#${ticket.number}`).join(', ')}`}
      </p>
      {card.exceptionCount === 0 ? null : (
        <p className="text-caption text-muted">
          Exceptions {card.exceptionCount} ({card.unapprovedExceptionCount} unapproved)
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
      {error === undefined ? null : (
        <p role="alert" className="text-body-sm break-words text-bad">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-1.5">
        {unapproved.map((exception) => {
          const key = `${card.itemId}:exception:${exception.targetDifference}`
          return (
            <Button
              key={key}
              pending={pendingKey === key}
              aria-label={`Approve exception ${exception.targetDifference} on ${card.itemId}`}
              title={`Approve the exception: ${exception.targetDifference}`}
              onClick={() =>
                onAction(key, card, () =>
                  api.approveException(card.itemId, OWNER, exception.targetDifference),
                )
              }
            >
              Approve exception
            </Button>
          )
        })}
        {leannessBreached ? (
          <Button
            pending={pendingKey === `${card.itemId}:leanness`}
            aria-label={`Approve leanness breach on ${card.itemId}`}
            onClick={() =>
              onAction(`${card.itemId}:leanness`, card, () =>
                api.approveLeanness(card.itemId, OWNER),
              )
            }
          >
            Approve leanness breach
          </Button>
        ) : null}
        {card.hasProof && card.ownerConfirmation === null ? (
          <Button
            variant="primary"
            pending={pendingKey === `${card.itemId}:confirm`}
            aria-label={`Confirm done for ${card.itemId}`}
            onClick={() =>
              onAction(`${card.itemId}:confirm`, card, () => api.confirmDone(card.itemId, OWNER))
            }
          >
            Confirm done
          </Button>
        ) : null}
      </div>
    </article>
  )
}
