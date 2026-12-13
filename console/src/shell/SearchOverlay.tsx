import { Command } from 'cmdk'
import type { ApiClient } from '../api/client.ts'
import { Button } from '../kit/Button.tsx'
import { Icon } from '../kit/Icon.tsx'
import { OverlayFrame } from '../kit/OverlayFrame.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import type { DestinationId } from './destination-ids.ts'
import { SEARCH_MIN_CHARS, type SearchResult } from './search.ts'
import { useSearch } from './use-search.ts'

export interface SearchOverlayProps {
  open: boolean
  onClose(): void
  api: ApiClient
  /** The query lives in the shell, so closing and reopening keeps it, no-results included. */
  query: string
  onQueryChange(value: string): void
  /** False before the first build: an empty answer then reads as first-run, not no-results. */
  hasBuild: boolean
  onSelect(result: SearchResult): void
  onNavigate(destination: DestinationId): void
}

const ROW_CLASS =
  'flex min-h-10 cursor-pointer items-center gap-3 rounded-control px-3 text-text-2 data-[selected=true]:bg-surface-3 data-[selected=true]:text-text'

/**
 * The `/` search (ticket 21): items, tickets, runs and graph nodes grouped
 * by kind, keyboard operable from open to result to action (cmdk owns the
 * arrows and Enter; Escape closes through the shell key model). Selecting
 * a result only opens or navigates. States: type-first hint, skeleton
 * while reading, error with retry (a failed kind named when others
 * answer), first-run before any build, and no-results keeping the query.
 */
export function SearchOverlay(props: SearchOverlayProps) {
  const { open, onClose, api, query, onQueryChange, hasBuild, onSelect, onNavigate } = props
  const search = useSearch(api, query, open)
  const allFailed = search.status === 'ready' && search.errors.length >= 4
  return (
    <OverlayFrame open={open} label="Search items, tickets, runs and graph nodes">
      <Command label="Search items, tickets, runs and graph nodes" shouldFilter={false}>
        <Command.Input
          autoFocus
          aria-label="Search items, tickets, runs and graph nodes"
          placeholder="Search items, tickets, runs and graph nodes"
          value={query}
          onValueChange={onQueryChange}
          className="h-12 w-full border-b border-rule bg-transparent px-5 text-title text-text outline-none placeholder:text-muted focus-visible:-outline-offset-2!"
        />
        <Command.List className="max-h-[60vh] overflow-auto p-2">
          {search.status === 'idle' ? (
            <p className="px-3 py-2 text-body-sm text-muted">
              Type at least {SEARCH_MIN_CHARS} characters to search items, tickets, runs and graph
              nodes. Arrow keys move, Enter opens the result, Escape closes.
            </p>
          ) : null}
          {search.status === 'loading' ? (
            <div className="px-3 py-2">
              <Skeleton rows={3} label="Searching" />
            </div>
          ) : null}
          {search.status === 'ready' && allFailed ? (
            <div className="px-3 py-2">
              <p className="text-body font-semibold text-text">Search did not load</p>
              <p className="mt-1 text-body-sm text-muted">
                None of the four reads answered for &quot;{query.trim()}&quot;. The query is kept;
                retry when the server is reachable again.
              </p>
              <div className="mt-2">
                <Button onClick={search.retry}>Retry search</Button>
              </div>
            </div>
          ) : null}
          {search.groups.map((group) => (
            <Command.Group
              key={`${group.kind}-${group.label}`}
              heading={`${group.label} (${group.total})`}
            >
              {group.results.map((result) => (
                <Command.Item
                  key={`${result.kind}-${result.id}-${result.label}`}
                  value={`${result.kind} ${result.id} ${result.label} ${result.detail}`}
                  onSelect={() => {
                    onSelect(result)
                    onClose()
                  }}
                  className={ROW_CLASS}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{result.label}</span>
                    <span className="block truncate text-caption text-muted">{result.detail}</span>
                  </span>
                </Command.Item>
              ))}
              {group.total > group.results.length ? (
                <p className="px-3 py-1 text-caption text-muted">
                  Showing {group.results.length} of {group.total} in {group.label}. Refine the
                  search to see more.
                </p>
              ) : null}
            </Command.Group>
          ))}
          {search.status === 'ready' && !allFailed && search.total === 0 ? (
            hasBuild ? (
              <div className="px-3 py-2">
                <p className="text-body-sm text-muted">
                  No results for &quot;{query.trim()}&quot; in items, tickets, runs or graph nodes.
                  The query is kept; clear it or refine it to search again.
                </p>
                <div className="mt-2">
                  <Button onClick={() => onQueryChange('')}>Clear search</Button>
                </div>
              </div>
            ) : (
              <div className="px-3 py-2">
                <p className="text-body-sm text-muted">
                  No graph is built yet, so there are no items or graph nodes to find yet, and
                  nothing matched in tickets or runs. Build the graph from Overview, then search
                  again.
                </p>
                <div className="mt-2">
                  <Button
                    variant="primary"
                    onClick={() => {
                      onClose()
                      onNavigate('overview')
                    }}
                  >
                    Go to Overview
                  </Button>
                </div>
              </div>
            )
          ) : null}
          {search.status === 'ready' && !allFailed && search.errors.length > 0 ? (
            <div className="px-3 py-2">
              <p className="flex flex-wrap items-center gap-2 text-body-sm text-text-2">
                <Icon name="alert" className="text-text" />
                {search.errors.map((failure) => `${failure.label} could not be read`).join('; ')}.
                The other results above are from reads that answered.
                <Button variant="link" onClick={search.retry}>
                  Retry search
                </Button>
              </p>
            </div>
          ) : null}
          {search.status === 'ready' ? (
            <p className="px-3 py-1 text-caption text-muted">
              Runs search covers the 100 most recent jobs. Selecting a result opens it or goes to
              its screen; search never writes.
            </p>
          ) : null}
        </Command.List>
      </Command>
    </OverlayFrame>
  )
}
