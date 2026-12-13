import type { RefObject } from 'react'
import type { ApiClient, ApiError } from '../api/client.ts'
import type { Job, StatusReport } from '../api/types.ts'
import type { Density } from './density.ts'
import type { DestinationId } from './destination-ids.ts'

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
}
