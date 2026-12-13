import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react'
import { type ApiError, ApiError as ApiErrorClass } from '../api/client.ts'
import type { ChecklistEntry, ChecklistPastePreview, ChecklistView } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Icon } from '../kit/Icon.tsx'
import { NoResultsEmptyState } from '../kit/NoResultsEmptyState.tsx'
import { Progress } from '../kit/Progress.tsx'
import { Select } from '../kit/Select.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { Textarea } from '../kit/Textarea.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { noPortItemsSentence } from './no-items-empty.ts'

/** The single-owner console records CRUD edits as the owner. */
const OWNER = 'owner'

type ChecklistFilter = 'all' | 'open' | 'done' | 'linked'

const FILTERS: Array<{ value: ChecklistFilter; label: string }> = [
  { value: 'all', label: 'All entries' },
  { value: 'open', label: 'Open entries' },
  { value: 'done', label: 'Done entries' },
  { value: 'linked', label: 'Linked entries' },
]

function matchesFilter(entry: ChecklistEntry, filter: ChecklistFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'open') return entry.status === 'open'
  if (filter === 'done') return entry.status === 'done'
  return entry.itemId !== undefined || entry.ticket !== undefined
}

/** Entries to show: matches plus their ancestors, so the tree stays nested. */
function visibleIds(entries: readonly ChecklistEntry[], filter: ChecklistFilter): Set<string> {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const visible = new Set<string>()
  for (const entry of entries) {
    if (!matchesFilter(entry, filter)) continue
    let cursor: ChecklistEntry | undefined = entry
    while (cursor !== undefined) {
      visible.add(cursor.id)
      cursor = cursor.parentId === undefined ? undefined : byId.get(cursor.parentId)
    }
  }
  return visible
}

function descendantCounts(
  entries: readonly ChecklistEntry[],
): Map<string, { done: number; total: number }> {
  const childrenOf = new Map<string, ChecklistEntry[]>()
  for (const entry of entries) {
    if (entry.parentId === undefined) continue
    const siblings = childrenOf.get(entry.parentId) ?? []
    siblings.push(entry)
    childrenOf.set(entry.parentId, siblings)
  }
  const counts = new Map<string, { done: number; total: number }>()
  const countFor = (entry: ChecklistEntry): { done: number; total: number } => {
    const known = counts.get(entry.id)
    if (known !== undefined) return known
    let done = 0
    let total = 0
    for (const child of childrenOf.get(entry.id) ?? []) {
      total += 1
      if (child.status === 'done') done += 1
      const nestedCounts = countFor(child)
      done += nestedCounts.done
      total += nestedCounts.total
    }
    const value = { done, total }
    counts.set(entry.id, value)
    return value
  }
  for (const entry of entries) countFor(entry)
  return counts
}

interface TickDraft {
  by: string
  proofRef: string
}

interface EditDraft {
  title: string
  parentId: string
  itemId: string
  ticketNumber: string
}

/**
 * The checklist once loaded (ticket #74): an editable tree with roll-up
 * progress. Entries add, rename, nest, link and remove through the same
 * store the MCP tools use; ticking is only ever on proof (the holder, a
 * proof reference from the item proof record, and the read revisions), so
 * a stale tick is refused inline with the newer entry kept. Pasted
 * lines preview first (ticket #22) and confirm only under the preview's
 * checklist revision. Keyboard: Tab reaches every control, arrows or
 * j/k move between entries.
 */
export function ChecklistBrowser(props: ScreenProps) {
  const { api, status, keyHandler, graphVersion, onSummary, onChips } = props
  const [view, setView] = useState<ChecklistView | null>(null)
  const [itemCount, setItemCount] = useState<number | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [filter, setFilter] = useState<ChecklistFilter>('all')
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [entryErrors, setEntryErrors] = useState<Record<string, string>>({})
  const [addTitle, setAddTitle] = useState('')
  const [addParentId, setAddParentId] = useState('')
  const [addItemId, setAddItemId] = useState('')
  const [addTicketNumber, setAddTicketNumber] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const [pasteText, setPasteText] = useState('')
  const [pastePreview, setPastePreview] = useState<ChecklistPastePreview | null>(null)
  const [pasteError, setPasteError] = useState<string | null>(null)
  const [pasteNotice, setPasteNotice] = useState<string | null>(null)
  const [tickDrafts, setTickDrafts] = useState<Record<string, TickDraft>>({})
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null)
  const entryRefs = useRef(new Map<string, HTMLElement>())

  const load = useCallback(async (): Promise<void> => {
    try {
      setView(await api.checklist())
      setError(null)
    } catch (cause) {
      setError(cause instanceof ApiErrorClass ? cause : (cause as ApiError))
      return
    }
    // The built-but-no-items sentence (ticket 120) may only claim that no
    // items exist when the read proves it; a failed read claims nothing.
    try {
      setItemCount((await api.items()).length)
    } catch {
      setItemCount(null)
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

  const entries = view?.entries ?? []
  const visible = visibleIds(entries, filter)
  const visibleEntries = entries.filter((entry) => visible.has(entry.id))
  const rollup = descendantCounts(entries)

  const focusEntry = useCallback(
    (from: HTMLElement | null, delta: number): void => {
      const elements = visibleEntries
        .map((entry) => entryRefs.current.get(entry.id))
        .filter((element): element is HTMLElement => element !== undefined)
      if (elements.length === 0) return
      const current = from === null ? -1 : elements.indexOf(from)
      const next =
        current < 0
          ? elements[0]
          : elements[Math.min(elements.length - 1, Math.max(0, current + delta))]
      next?.focus()
    },
    [visibleEntries],
  )

  useEffect(() => {
    keyHandler.current = {
      move: (delta) => focusEntry(document.activeElement as HTMLElement | null, delta),
      peek: () => focusEntry(document.activeElement as HTMLElement | null, 0),
      open: () => focusEntry(document.activeElement as HTMLElement | null, 0),
    }
    return () => {
      keyHandler.current = null
    }
  }, [focusEntry, keyHandler])

  useEffect(() => {
    if (view !== null) onSummary(`${view.progress.done} of ${view.progress.total} done`)
  }, [onSummary, view])

  useEffect(() => {
    onChips(
      filter === 'all'
        ? []
        : [
            {
              key: 'checklist-filter',
              label: `Show: ${FILTERS.find((option) => option.value === filter)?.label ?? filter}`,
              onRemove: () => setFilter('all'),
            },
          ],
    )
  }, [filter, onChips])

  const failureText = (cause: unknown): string => {
    const failure = cause instanceof ApiErrorClass ? cause : undefined
    return failure === undefined
      ? 'The action did not run. Retry it from the entry.'
      : `${failure.message} (${failure.code})`
  }

  const runEntryAction = async (
    key: string,
    entryId: string,
    action: () => Promise<unknown>,
  ): Promise<void> => {
    setPendingKey(key)
    try {
      await action()
      setEntryErrors((current) => {
        const next = { ...current }
        delete next[entryId]
        return next
      })
      await load()
    } catch (cause) {
      setEntryErrors((current) => ({ ...current, [entryId]: failureText(cause) }))
    } finally {
      setPendingKey(null)
    }
  }

  const parseTicketNumber = (value: string): number | null | undefined => {
    const trimmed = value.trim()
    if (trimmed === '') return null
    const number = Number(trimmed)
    return Number.isInteger(number) && number > 0 ? number : undefined
  }

  const submitAdd = (): void => {
    const title = addTitle.trim()
    if (title === '') {
      setAddError('Give the entry a title, then add it again.')
      return
    }
    const ticketNumber = parseTicketNumber(addTicketNumber)
    if (ticketNumber === undefined) {
      setAddError('The ticket number must be a positive whole number, or empty.')
      return
    }
    void runEntryAction('add-entry', '__add__', async () => {
      await api.addChecklistEntry({
        by: OWNER,
        title,
        ...(addParentId === '' ? {} : { parentId: addParentId }),
        ...(addItemId.trim() === '' ? {} : { itemId: addItemId.trim() }),
        ...(ticketNumber === null ? {} : { ticket: { number: ticketNumber, kind: 'issue' } }),
      })
      setAddTitle('')
      setAddItemId('')
      setAddTicketNumber('')
      setAddError(null)
    }).catch(() => undefined)
  }

  const submitPastePreview = async (): Promise<void> => {
    setPasteError(null)
    setPasteNotice(null)
    setPendingKey('paste-preview')
    try {
      const preview = await api.previewChecklistPaste(pasteText)
      if (preview.entries.length === 0) {
        setPastePreview(null)
        setPasteNotice(
          'Nothing to add: the paste has no non-empty lines, so no entries were created.',
        )
        return
      }
      setPastePreview(preview)
    } catch (cause) {
      setPasteError(failureText(cause))
    } finally {
      setPendingKey(null)
    }
  }

  const cancelPaste = (): void => {
    setPastePreview(null)
    setPasteText('')
    setPasteError(null)
    setPasteNotice(null)
  }

  const submitPasteConfirm = async (): Promise<void> => {
    if (pastePreview === null) return
    setPasteError(null)
    setPasteNotice(null)
    setPendingKey('paste-confirm')
    try {
      await api.confirmChecklistPaste(pastePreview.entries, pastePreview.checklistRevision, OWNER)
      cancelPaste()
      await load()
    } catch (cause) {
      // A stale confirm keeps the preview on screen with the refusal
      // inline: nothing was written, and the owner re-previews or cancels.
      setPasteError(failureText(cause))
    } finally {
      setPendingKey(null)
    }
  }

  const submitTick = (entry: ChecklistEntry): void => {
    const draft = tickDrafts[entry.id] ?? { by: '', proofRef: '' }
    void runEntryAction(`${entry.id}:tick`, entry.id, () =>
      api.tickChecklistEntry(entry.id, {
        by: draft.by.trim(),
        proofRef: draft.proofRef.trim(),
        expectedRevision: entry.rev,
        expectedCriteriaRevision: entry.criteriaRevision,
      }),
    )
  }

  const startEdit = (entry: ChecklistEntry): void => {
    setEditingId(entry.id)
    setEditDraft({
      title: entry.title,
      parentId: entry.parentId ?? '',
      itemId: entry.itemId ?? '',
      ticketNumber: entry.ticket === undefined ? '' : String(entry.ticket.number),
    })
  }

  const submitEdit = (entry: ChecklistEntry): void => {
    if (editDraft === null) return
    const title = editDraft.title.trim()
    if (title === '') {
      setEntryErrors((current) => ({
        ...current,
        [entry.id]: 'Give the entry a title, then save the changes again.',
      }))
      return
    }
    const ticketNumber = parseTicketNumber(editDraft.ticketNumber)
    if (ticketNumber === undefined) {
      setEntryErrors((current) => ({
        ...current,
        [entry.id]: 'The ticket number must be a positive whole number, or empty.',
      }))
      return
    }
    void runEntryAction(`${entry.id}:save`, entry.id, async () => {
      let current = entry
      if (title !== entry.title) {
        current = (await api.renameChecklistEntry(entry.id, OWNER, title, current.rev)) ?? current
      }
      const wantedParent = editDraft.parentId === '' ? null : editDraft.parentId
      if (wantedParent !== (entry.parentId ?? null)) {
        current =
          (await api.moveChecklistEntry(entry.id, OWNER, wantedParent, current.rev)) ?? current
      }
      const wantedItem = editDraft.itemId.trim() === '' ? null : editDraft.itemId.trim()
      const wantedTicket =
        ticketNumber === null
          ? null
          : { number: ticketNumber, kind: entry.ticket?.kind ?? ('issue' as const) }
      const itemChanged = wantedItem !== (entry.itemId ?? null)
      const ticketChanged =
        (wantedTicket === null) !== (entry.ticket === undefined) ||
        (wantedTicket !== null &&
          entry.ticket !== undefined &&
          wantedTicket.number !== entry.ticket.number)
      if (itemChanged || ticketChanged) {
        current =
          (await api.linkChecklistEntry(
            entry.id,
            OWNER,
            {
              ...(itemChanged ? { itemId: wantedItem } : {}),
              ...(ticketChanged ? { ticket: wantedTicket } : {}),
            },
            current.rev,
          )) ?? current
      }
      setEditingId(null)
      setEditDraft(null)
    })
  }

  const onEntryKeyDown = (event: KeyboardEvent<HTMLElement>, entryId: string): void => {
    const element = entryRefs.current.get(entryId)
    if (event.key === 'ArrowDown' || event.key === 'j') {
      event.preventDefault()
      focusEntry(element ?? null, 1)
    } else if (event.key === 'ArrowUp' || event.key === 'k') {
      event.preventDefault()
      focusEntry(element ?? null, -1)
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
        <Skeleton rows={8} label="Loading the checklist" />
      </div>
    )
  }

  const parentOptions = (excludingId?: string) => [
    { value: '', label: 'Root level' },
    ...entries
      .filter((entry) => entry.id !== excludingId)
      .map((entry) => ({ value: entry.id, label: entry.title })),
  ]

  const addForm = (
    <section
      aria-label="Add a checklist entry"
      className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
    >
      <div className="flex flex-wrap items-end gap-2">
        <TextInput label="New entry title" value={addTitle} onChange={setAddTitle} />
        <Select
          label="Parent entry"
          value={addParentId}
          options={parentOptions()}
          onChange={setAddParentId}
        />
        <TextInput label="Item id (optional)" value={addItemId} onChange={setAddItemId} />
        <TextInput
          label="Ticket number (optional)"
          value={addTicketNumber}
          onChange={setAddTicketNumber}
        />
        <Button variant="primary" pending={pendingKey === 'add-entry'} onClick={submitAdd}>
          Add an entry
        </Button>
      </div>
      {addError === null ? null : (
        <p role="alert" className="text-body-sm text-bad">
          {addError}
        </p>
      )}
      {entryErrors.__add__ === undefined ? null : (
        <p role="alert" className="text-body-sm text-bad">
          {entryErrors.__add__}
        </p>
      )}
    </section>
  )

  const pasteForm = (
    <section
      aria-label="Paste a list of entries"
      className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
    >
      <Textarea
        label="Pasted list, one entry per line"
        value={pasteText}
        rows={4}
        onChange={(value) => {
          setPasteText(value)
          // Editing the text voids any preview taken from the old text.
          setPastePreview(null)
          setPasteError(null)
          setPasteNotice(null)
        }}
      />
      <p className="max-w-[72ch] text-caption text-muted">
        One entry is added per non-empty line. Leading bullets (-, *, •), numbers (1. or 1)) and
        task checkboxes ([ ] or [x]) are stripped. Indentation is ignored, so every line starts at
        the root level; nest afterwards with Edit. Duplicate lines are kept as separate entries with
        distinct ids. Pasted entries start open and unticked, with no proof.
      </p>
      <div className="flex flex-wrap gap-1.5">
        <Button
          variant="primary"
          pending={pendingKey === 'paste-preview'}
          onClick={() => void submitPastePreview()}
        >
          Preview pasted entries
        </Button>
      </div>
      {pasteNotice === null ? null : (
        <p role="status" className="text-body-sm text-muted">
          {pasteNotice}
        </p>
      )}
      {pasteError === null ? null : (
        <p role="alert" className="text-body-sm break-words text-bad">
          {pasteError}
        </p>
      )}
      {pastePreview === null ? null : (
        <fieldset aria-label="Paste preview" className="m-0 flex flex-col gap-2 border-0 p-0">
          <p className="text-body-sm text-text">
            {pastePreview.entries.length} entr{pastePreview.entries.length === 1 ? 'y' : 'ies'} will
            be added, one per line:
          </p>
          <ul className="flex list-none flex-col gap-1 p-0">
            {pastePreview.entries.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center gap-2 text-body-sm">
                <span className="font-semibold text-text">{entry.title}</span>
                <span className="font-mono text-caption text-muted">{entry.id}</span>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-1.5">
            <Button
              variant="primary"
              pending={pendingKey === 'paste-confirm'}
              onClick={() => void submitPasteConfirm()}
            >
              Add {pastePreview.entries.length} pasted entr
              {pastePreview.entries.length === 1 ? 'y' : 'ies'}
            </Button>
            <Button onClick={cancelPaste}>Cancel paste</Button>
          </div>
        </fieldset>
      )}
    </section>
  )

  if (view.progress.total === 0) {
    return (
      <div className="flex flex-col gap-3 px-6 py-5 max-[1000px]:px-4">
        <section className="grid min-h-[min(40vh,320px)] content-center justify-items-center gap-2 rounded-card border border-dashed border-rule-strong p-8 text-center">
          <h2 className="text-title font-semibold text-text">No checklist entries yet</h2>
          <p className="max-w-[52ch] text-body-sm text-muted">
            Entries are added here and ticked by agents with recorded proof.
          </p>
          {itemCount === 0 && noPortItemsSentence(status) !== null ? (
            <p className="max-w-[52ch] text-body-sm text-muted">
              {noPortItemsSentence(status)} Seed items from Tier 0 capabilities on the Items screen,
              then link entries to them here.
            </p>
          ) : null}
        </section>
        {addForm}
      </div>
    )
  }

  const childrenOf = (parentId: string | undefined): ChecklistEntry[] =>
    entries.filter(
      (entry) =>
        visible.has(entry.id) &&
        (parentId === undefined ? entry.parentId === undefined : entry.parentId === parentId),
    )

  const renderEntry = (entry: ChecklistEntry): React.ReactNode => {
    const isEditing = editingId === entry.id && editDraft !== null
    const draft = tickDrafts[entry.id] ?? { by: '', proofRef: '' }
    const counts = rollup.get(entry.id)
    const criteriaNote =
      entry.itemId === undefined
        ? null
        : entry.currentCriteriaRevision === null ||
            entry.currentCriteriaRevision === entry.criteriaRevision
          ? `Criteria revision ${entry.criteriaRevision}`
          : `Criteria snapshot ${entry.criteriaRevision}, current ${entry.currentCriteriaRevision} (re-link to refresh)`
    return (
      <li key={entry.id} className="flex flex-col gap-2">
        <article
          tabIndex={-1}
          data-checklist-entry={entry.id}
          aria-label={`${entry.id}: ${entry.title}`}
          ref={(element) => {
            if (element === null) entryRefs.current.delete(entry.id)
            else entryRefs.current.set(entry.id, element)
          }}
          onKeyDown={(event) => onEntryKeyDown(event, entry.id)}
          className="flex flex-col gap-1.5 rounded-control border border-rule bg-surface-2 p-2.5 focus-visible:border-text"
        >
          <span className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 text-body-sm font-semibold text-text">
              {entry.status === 'done' ? <Icon name="check" className="text-text" /> : null}
              {entry.status === 'done' ? 'Done' : 'Open'}
            </span>
            <span className="text-body-sm font-semibold text-text">{entry.title}</span>
            <span className="font-mono text-caption text-muted">{entry.id}</span>
          </span>
          <span className="text-caption text-muted">
            {entry.itemId === undefined ? 'No linked item' : `Item ${entry.itemId}`}
            {entry.ticket === undefined
              ? ''
              : ` · Ticket #${entry.ticket.number} (${entry.ticket.kind})`}
            {criteriaNote === null ? '' : ` · ${criteriaNote}`}
            {entry.itemId === undefined
              ? ''
              : entry.assignee === null
                ? ' · Not assigned'
                : ` · Assignee ${entry.assignee}`}
            {` · Revision ${entry.rev}`}
          </span>
          {entry.doneWhen === '' ? null : (
            <p className="text-body-sm text-text-2">Done when: {entry.doneWhen}</p>
          )}
          {counts === undefined || counts.total === 0 ? null : (
            <p className="text-caption text-muted">
              Sub-entries: {counts.done} of {counts.total} done
            </p>
          )}
          {entry.proofRef === undefined ? null : (
            <p className="text-caption text-muted">Proof: {entry.proofRef}</p>
          )}
          {entryErrors[entry.id] === undefined ? null : (
            <p role="alert" className="text-body-sm break-words text-bad">
              {entryErrors[entry.id]}
            </p>
          )}
          {entry.status === 'done' ? null : (
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-end gap-2">
                {entry.itemId === undefined ? (
                  <p className="text-body-sm text-muted">
                    Link this entry to an item first: a tick needs a linked item with a holder and a
                    proof record.
                  </p>
                ) : (
                  <>
                    <TextInput
                      label="Agent identity"
                      value={draft.by}
                      onChange={(value) =>
                        setTickDrafts((current) => ({
                          ...current,
                          [entry.id]: { by: value, proofRef: draft.proofRef },
                        }))
                      }
                    />
                    <TextInput
                      label="Proof reference"
                      value={draft.proofRef}
                      onChange={(value) =>
                        setTickDrafts((current) => ({
                          ...current,
                          [entry.id]: { by: draft.by, proofRef: value },
                        }))
                      }
                    />
                    <Button
                      variant="primary"
                      pending={pendingKey === `${entry.id}:tick`}
                      aria-label={`Tick entry ${entry.id}`}
                      onClick={() => submitTick(entry)}
                    >
                      Tick entry
                    </Button>
                  </>
                )}
                <Button
                  aria-label={`Edit entry ${entry.id}`}
                  onClick={() => {
                    if (isEditing) {
                      setEditingId(null)
                      setEditDraft(null)
                    } else {
                      startEdit(entry)
                    }
                  }}
                >
                  {isEditing ? 'Close editor' : 'Edit entry'}
                </Button>
              </div>
              {entry.proofRefs.length === 0 ? null : (
                <p className="text-caption break-words text-muted">
                  The proof record carries: {entry.proofRefs.join(', ')}
                </p>
              )}
            </div>
          )}
          {!isEditing ? null : (
            <div className="flex flex-col gap-2 border-t border-rule pt-2">
              <div className="flex flex-wrap items-end gap-2">
                <TextInput
                  label="Entry title"
                  value={editDraft.title}
                  onChange={(value) => setEditDraft({ ...editDraft, title: value })}
                />
                <Select
                  label="Parent entry"
                  value={editDraft.parentId}
                  options={parentOptions(entry.id)}
                  onChange={(value) => setEditDraft({ ...editDraft, parentId: value })}
                />
                <TextInput
                  label="Item id (blank unlinks)"
                  value={editDraft.itemId}
                  onChange={(value) => setEditDraft({ ...editDraft, itemId: value })}
                />
                <TextInput
                  label="Ticket number (blank unlinks)"
                  value={editDraft.ticketNumber}
                  onChange={(value) => setEditDraft({ ...editDraft, ticketNumber: value })}
                />
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  variant="primary"
                  pending={pendingKey === `${entry.id}:save`}
                  aria-label={`Save entry ${entry.id}`}
                  onClick={() => submitEdit(entry)}
                >
                  Save entry changes
                </Button>
                <Button
                  pending={pendingKey === `${entry.id}:remove`}
                  aria-label={`Remove entry ${entry.id}`}
                  onClick={() =>
                    void runEntryAction(`${entry.id}:remove`, entry.id, async () => {
                      await api.removeChecklistEntry(entry.id, OWNER, entry.rev)
                      setEditingId(null)
                      setEditDraft(null)
                    })
                  }
                >
                  Remove entry
                </Button>
              </div>
              <p className="text-caption text-muted">
                Removing an entry promotes its sub-entries to the root level.
              </p>
            </div>
          )}
        </article>
        {childrenOf(entry.id).length === 0 ? null : (
          <ul className="ml-4 flex list-none flex-col gap-2 p-0 pl-3">
            {childrenOf(entry.id).map((child) => renderEntry(child))}
          </ul>
        )}
      </li>
    )
  }

  return (
    <div className="flex min-h-0 flex-col gap-3 px-6 py-5 max-[1000px]:px-4">
      {status?.stale === true ? (
        <p className="flex flex-wrap items-center gap-2 rounded-card border border-rule-strong bg-surface-2 px-3 py-2 text-body-sm text-text-2">
          <Icon name="alert" className="text-text" />
          The graph is stale, so checklist facts may be out of date.
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Select
          label="Show"
          value={filter}
          options={FILTERS}
          onChange={(value) => setFilter(value as ChecklistFilter)}
        />
        <Progress
          done={view.progress.done}
          total={view.progress.total}
          complete={view.progress.total > 0 && view.progress.done === view.progress.total}
          label={`${view.progress.done} of ${view.progress.total} entries done`}
        />
        <p className="max-w-[52ch] text-body-sm text-muted">
          An entry ticks only on proof: the holding agent, a proof reference from the item proof
          record, and the revisions read here.
        </p>
      </div>
      {addForm}
      {/* The paste panel rides the populated checklist only: the empty
          state keeps its exactly one action (Add an entry, D10). */}
      {pasteForm}
      {visibleEntries.length === 0 ? (
        <NoResultsEmptyState
          title="No entries match this filter"
          description={`No entry is ${FILTERS.find((option) => option.value === filter)?.label.toLowerCase() ?? filter} right now. Clear the filter to see the whole checklist.`}
          onClear={() => setFilter('all')}
        />
      ) : (
        <ul className="flex list-none flex-col gap-2 p-0" aria-label="Checklist entries">
          {childrenOf(undefined).map((entry) => renderEntry(entry))}
        </ul>
      )}
      <p className="text-caption text-muted">
        Arrow keys or j and k move between entries. Tab reaches each action.
      </p>
    </div>
  )
}
