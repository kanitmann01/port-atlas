import type { RefObject } from 'react'
import type { ApiClient, ApiError } from '../api/client.ts'
import type { Job, StatusReport } from '../api/types.ts'
import type { Density } from './density.ts'
import type { DestinationId } from './destination-ids.ts'
import type { UrlParams } from './url-state.ts'

/**
 * The record a screen has focused (ticket 21): the palette acts on this
 * record. It carries identity and words only, never a writable state.
 */
export interface FocusRecord {
  kind: 'item' | 'ticket' | 'run' | 'node'
  id: string
  label: string
  destination: DestinationId
}

/** What the shell forwards to the active screen's list. */
export interface ScreenKeyHandler {
  move(delta: number): void
  peek(): void
  open(): void
}

/** A filter shown as a removable chip in the top bar. */
export interface FilterChip {
  key: string
  label: string
  onRemove(): void
}

/** The props every destination component receives from the shell. */
export interface ScreenProps {
  api: ApiClient
  /** The workspace status, null until it has loaded. */
  status: StatusReport | null
  statusError: ApiError | null
  onRetryStatus(): void
  /** The job this console started or reattached to, if any. */
  job: Job | null
  startBuild(): void
  /** Start the ticket sync job (ticket #15), through the shared job slot. */
  startSync(): void
  /** Adopt a screen-started job (a swarm retry) into the shell's shared job and tray. */
  onTrackJob?(job: Job): void
  /** The active screen registers its list keys here while it is mounted. */
  keyHandler: RefObject<ScreenKeyHandler | null>
  onPeek(nodeId: string): void
  onOpen(nodeId: string): void
  /**
   * Open the proof detail full-screen route for one item (ticket #96): the
   * shell renders it in place of the destination screen, the same route
   * container the promoted node page uses, never a panel or modal.
   */
  onOpenProof(itemId: string): void
  /** Changes whenever a job ends, so screens refetch what the build changed. */
  graphVersion: number
  /** The destination the shell is showing. */
  destination: DestinationId
  /** Move to another destination (the rail, a chord or an in-screen action). */
  onNavigate(destination: DestinationId): void
  /** The density of this view, from the status line. */
  density: Density
  /** The screen reports "shown of total" for the status line. */
  onSummary(summary: string): void
  /** The screen shows its active filters as top-bar chips. */
  onChips(chips: FilterChip[]): void
  /**
   * The validated URL params this mounting opened with (ticket 21): the
   * screen seeds its filters and focused record from them once. Absent on
   * screens mounted outside the shell.
   */
  urlParams?: UrlParams
  /** Write this screen's filter and focus keys back to the URL; null removes a key. */
  onUrlParams?(patch: Partial<Record<keyof UrlParams, string | null>>): void
  /** Report the focused record so the palette can act on it; null clears it. */
  onFocusRecord?(record: FocusRecord | null): void
  /**
   * Re-read the rail counts after a successful write that changes them. The
   * shell keeps the last counts if the read fails; screens never derive them.
   */
  onRefreshCounts?(): Promise<void> | void
  /**
   * The focused node page the shell is showing for this destination, or null.
   * The Port map uses it so its URL writer keeps a deep-linked node focused
   * while the node page sits over the list.
   */
  focusedNodeId?: string | null
}
