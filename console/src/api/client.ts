import { type MapQuery, mapQueryString } from './query.ts'
import type {
  AbsorbItemInput,
  AbsorptionMutationResult,
  AddChecklistEntryInput,
  ApproveCriteriaInput,
  ApproveExceptionInput,
  ApproveInapplicabilityInput,
  ApproveLeannessInput,
  AssignQueueInput,
  AttachAdvisorNotesInput,
  BoardCard,
  BoardView,
  CapabilitySelection,
  ChecklistEntry,
  ChecklistPastePreview,
  ChecklistPastePreviewEntry,
  ChecklistTicketRef,
  ChecklistView,
  ConfirmDoneInput,
  ConvertAdvisorNoteInput,
  Counts,
  CriteriaView,
  DecideProposalInput,
  DiscoveredFeatureView,
  DiscoveryRecord,
  DiscoveryView,
  EditProposalInput,
  EventsPage,
  Health,
  ItemReadView,
  ItemsFeaturesSummary,
  Job,
  JobListPage,
  JobsQuery,
  MapPage,
  NodeDetail,
  OverviewCharts,
  QueueAssignResult,
  QueueEntryView,
  QueueHandOff,
  QueueJobSheetView,
  QueueRemoval,
  QueueView,
  ReleaseQueueInput,
  ReviewCompletionResult,
  ReviewDecisionResult,
  ReviewProposalView,
  ReviewQueueView,
  SaveCriteriaDraftInput,
  ScopePlanActionInput,
  ScopePlanDetailView,
  ScopePlanDraftInput,
  ScopePlanDriftView,
  ScopePlanMutationResult,
  ScopePlanPreviewResult,
  ScopePlanSummaryView,
  SeedTier0Result,
  SelectUnitResult,
  SessionView,
  StatusReport,
  TicketDetailView,
  TicketKindFilter,
  TicketLinkPreviewView,
  TicketsLedgerView,
  TicketTab,
  WaiveAdvisorNoteInput,
  WhoResult,
} from './types.ts'

/** A failed request, carrying the server's error anatomy. */
export class ApiError extends Error {
  readonly code: string
  readonly status: number
  readonly why: string | undefined
  readonly fix: string | undefined
  readonly preserved: string | undefined

  constructor(details: {
    code: string
    message: string
    status: number
    why?: string | undefined
    fix?: string | undefined
    preserved?: string | undefined
  }) {
    super(details.message)
    this.name = 'ApiError'
    this.code = details.code
    this.status = details.status
    this.why = details.why
    this.fix = details.fix
    this.preserved = details.preserved
  }
}

export interface ApiClient {
  health(): Promise<Health>
  status(): Promise<StatusReport>
  counts(): Promise<Counts>
  /** Scope and burn series from the recorded event log (ticket #31). */
  overviewCharts(): Promise<OverviewCharts>
  map(query: MapQuery): Promise<MapPage>
  node(id: string): Promise<NodeDetail>
  startBuild(): Promise<Job>
  /** Start the ticket sync job (ticket #15): read-only through gh, server-side. */
  startSync(): Promise<Job>
  cancelJob(id: string): Promise<Job>
  /** Retry a failed, partial, interrupted or cancelled swarm job ticket 205. */
  retryJob(id: string): Promise<Job>
  job(id: string): Promise<Job>
  activeJob(): Promise<Job | null>
  exchangeToken(token: string): Promise<void>
  /** The server-bound acting identity for this session (D38). */
  sessionIdentity(): Promise<SessionView>
  /** Switch the session's bound identity using that identity's credential. */
  setSessionIdentity(identityId: string, credential: string): Promise<SessionView>
  board(): Promise<BoardView>
  items(): Promise<BoardCard[]>
  item(itemId: string): Promise<ItemReadView>
  /** Seed port items from Tier 0 capabilities (ticket 120). */
  seedTier0Items(): Promise<SeedTier0Result>
  /** Items plus the discovered-feature coverage summary (ticket 147). */
  itemsView(): Promise<{ items: BoardCard[]; features: ItemsFeaturesSummary }>
  /** Derive the migration unit for an owner node selection (ticket 146). */
  selectUnit(nodeIds: readonly string[], featureIds?: readonly string[]): Promise<SelectUnitResult>
  /** Every discovered feature with coverage (ticket 155). */
  features(): Promise<{ features: DiscoveredFeatureView[] }>
  /** Latest capability discovery record plus stored history summaries (ticket 212). */
  discovery(): Promise<DiscoveryView>
  /** Run deterministic structural capability discovery on the pinned export (ticket 212). */
  runDiscovery(): Promise<{ record: DiscoveryRecord }>
  /** Read-only selection of one discovered capability (ticket 212). */
  selectCapability(capabilityId: string): Promise<CapabilitySelection>
  /** Read-only preview scope plan for a capability or explicit scope (ticket 213). */
  previewScopePlan(input: ScopePlanDraftInput): Promise<ScopePlanPreviewResult>
  /** Append a new immutable scope plan draft revision (ticket 213). */
  amendScopePlan(input: ScopePlanDraftInput): Promise<ScopePlanMutationResult>
  /** List stored scope plan summaries (ticket 213). */
  scopePlans(): Promise<{ plans: ScopePlanSummaryView[] }>
  /** Read one scope plan's revision history, approvals, creations and blockers. */
  scopePlan(planId: string): Promise<{ plan: ScopePlanDetailView; drift: ScopePlanDriftView }>
  /** Record owner approval for one stored scope plan revision. */
  approveScopePlan(planId: string, input: ScopePlanActionInput): Promise<ScopePlanMutationResult>
  /** Atomically create items from an approved scope plan revision. */
  createScopePlan(planId: string, input: ScopePlanActionInput): Promise<ScopePlanMutationResult>
  /** The newest event-log records (ticket 155). */
  events(limit?: number): Promise<EventsPage>
  /** Record a skip with its decision reference (ticket #16). */
  skipItem(itemId: string, input: { by: string; decisionRef: string }): Promise<BoardCard | null>
  /** Record or refresh explicit absorbedBy provenance (ticket 201). */
  absorbItem(itemId: string, input: AbsorbItemInput): Promise<AbsorptionMutationResult>
  /** Dispose of an absorbed item with its owner decision reference (ticket 201). */
  disposeAbsorbedItem(
    itemId: string,
    input: { by: string; decisionRef: string },
  ): Promise<AbsorptionMutationResult>
  /** Set who an item is for (ticket #16). */
  setItemWho(itemId: string, input: { by: string; who: 'owner' | 'agent' }): Promise<WhoResult>
  /** Edit non-gate item fields (ticket #16): title, area, who. */
  editItem(
    itemId: string,
    input: { by: string; title?: string; area?: string; who?: 'owner' | 'agent' },
  ): Promise<BoardCard | null>
  approveException(itemId: string, input: ApproveExceptionInput): Promise<BoardCard | null>
  approveInapplicability(
    itemId: string,
    input: ApproveInapplicabilityInput,
  ): Promise<BoardCard | null>
  approveLeanness(itemId: string, input: ApproveLeannessInput): Promise<BoardCard | null>
  confirmDone(itemId: string, input: ConfirmDoneInput): Promise<BoardCard | null>
  checklist(): Promise<ChecklistView>
  addChecklistEntry(input: AddChecklistEntryInput): Promise<ChecklistEntry | null>
  renameChecklistEntry(
    entryId: string,
    by: string,
    title: string,
    expectedRevision: number,
  ): Promise<ChecklistEntry | null>
  moveChecklistEntry(
    entryId: string,
    by: string,
    parentId: string | null,
    expectedRevision: number,
  ): Promise<ChecklistEntry | null>
  linkChecklistEntry(
    entryId: string,
    by: string,
    link: { itemId?: string | null; ticket?: ChecklistTicketRef | null },
    expectedRevision: number,
  ): Promise<ChecklistEntry | null>
  removeChecklistEntry(
    entryId: string,
    by: string,
    expectedRevision: number,
  ): Promise<{ removed: string }>
  tickChecklistEntry(
    entryId: string,
    input: {
      by: string
      proofRef: string
      expectedRevision: number
      expectedCriteriaRevision: number
    },
  ): Promise<ChecklistEntry | null>
  /** Preview pasted lines (ticket #22): writes nothing on the server. */
  previewChecklistPaste(text: string): Promise<ChecklistPastePreview>
  /** Confirm a paste preview (ticket #22) under its checklist revision guard. */
  confirmChecklistPaste(
    entries: readonly ChecklistPastePreviewEntry[],
    expectedChecklistRevision: string,
    by?: string,
  ): Promise<ChecklistEntry[]>
  criteria(itemId: string): Promise<CriteriaView>
  saveCriteriaDraft(itemId: string, input: SaveCriteriaDraftInput): Promise<CriteriaView>
  waiveAdvisorNote(
    itemId: string,
    noteId: string,
    input: WaiveAdvisorNoteInput,
  ): Promise<CriteriaView>
  convertAdvisorNote(
    itemId: string,
    noteId: string,
    input: ConvertAdvisorNoteInput,
  ): Promise<CriteriaView>
  approveCriteria(itemId: string, input: ApproveCriteriaInput): Promise<CriteriaView>
  attachAdvisorNotes(itemId: string, input: AttachAdvisorNotesInput): Promise<CriteriaView>
  queue(): Promise<QueueView>
  enqueueItem(itemId: string): Promise<QueueEntryView>
  removeQueuedItem(itemId: string): Promise<QueueRemoval>
  queueJobSheet(itemId: string): Promise<QueueJobSheetView>
  previewQueueHandOff(itemId: string, input: AssignQueueInput): Promise<QueueHandOff>
  assignQueuedItem(itemId: string, input: AssignQueueInput): Promise<QueueAssignResult>
  releaseQueuedItem(itemId: string, input?: ReleaseQueueInput): Promise<QueueEntryView>
  // Proposal review (ticket #97): additive methods in their own section.
  reviewQueue(): Promise<ReviewQueueView>
  reviewProposal(key: string): Promise<ReviewProposalView>
  decideProposal(key: string, input: DecideProposalInput): Promise<ReviewDecisionResult>
  editProposal(key: string, input: EditProposalInput): Promise<ReviewProposalView>
  completeProposal(key: string): Promise<ReviewCompletionResult>
  // Job history (ticket #99): additive method in its own section.
  jobs(query?: JobsQuery): Promise<JobListPage>
  // The tickets ledger (ticket 102): additive reads in their own section.
  // Read-only by decision D24: no create, edit or linking write exists. The
  // sync start above (ticket #15) is the one write-shaped action: it asks
  // the server to re-read GitHub through gh, never to write to it.
  tickets(query?: {
    tab?: TicketTab
    q?: string
    kind?: TicketKindFilter
    label?: string
  }): Promise<TicketsLedgerView>
  ticket(number: number): Promise<TicketDetailView>
  // The link dry run (ticket #27): a read that previews the marker
  // injection. Applying the link stays deferred; no write exists here.
  ticketLinkPreview(number: number, itemId: string): Promise<TicketLinkPreviewView>
}

interface ErrorBody {
  error?: {
    code?: string
    message?: string
    why?: string
    fix?: string
    preserved?: string
  }
}

/**
 * The console's whole view of the backend: one fetch per resource. `fetchImpl`
 * lets the tests thread the session cookie through the real in-process server.
 * Responses are cast to the shapes in types.ts for every resource alike,
 * criteria and queue included: there is no per-resource validation here.
 */
export function createApiClient(fetchImpl: typeof fetch = fetch): ApiClient {
  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    let response: Response
    try {
      response = await fetchImpl(path, {
        ...init,
        headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
      })
    } catch (error) {
      throw new ApiError({
        code: 'CONSOLE_OFFLINE',
        message: 'The console could not reach the server',
        why: error instanceof Error ? error.message : String(error),
        fix: 'Check that atlas serve is still running, then retry loading',
        status: 0,
      })
    }
    const body: unknown = await response.json().catch(() => null)
    if (!response.ok) {
      const details = ((body ?? {}) as ErrorBody).error ?? {}
      throw new ApiError({
        code: details.code ?? `CONSOLE_HTTP_${response.status}`,
        message: details.message ?? `The request to ${path} failed`,
        status: response.status,
        why: details.why,
        fix: details.fix,
        preserved: details.preserved,
      })
    }
    return body as T
  }

  return {
    health: () => request<Health>('/api/health'),
    status: () => request<StatusReport>('/api/status'),
    counts: () => request<Counts>('/api/counts'),
    overviewCharts: () => request<OverviewCharts>('/api/overview/charts'),
    map: (query) => request<MapPage>(`/api/map?${mapQueryString(query)}`),
    node: (id) => request<NodeDetail>(`/api/map/${encodeURIComponent(id)}`),
    startBuild: async () =>
      (await request<{ job: Job }>('/api/jobs/build', { method: 'POST' })).job,
    startSync: async () => (await request<{ job: Job }>('/api/jobs/sync', { method: 'POST' })).job,
    cancelJob: async (id) =>
      (
        await request<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}/cancel`, {
          method: 'POST',
        })
      ).job,
    retryJob: async (id) =>
      (
        await request<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}/retry`, {
          method: 'POST',
        })
      ).job,
    job: async (id) => (await request<{ job: Job }>(`/api/jobs/${id}`)).job,
    activeJob: async () => (await request<{ job: Job | null }>('/api/jobs/active')).job,
    exchangeToken: async (token) => {
      await request('/api/session', { method: 'POST', body: JSON.stringify({ token }) })
    },
    sessionIdentity: () => request<SessionView>('/api/session/identity'),
    setSessionIdentity: (identityId, credential) =>
      request<SessionView>('/api/session/identity', {
        method: 'POST',
        body: JSON.stringify({ identityId, credential }),
      }),
    board: () => request<BoardView>('/api/board'),
    items: async () => (await request<{ items: BoardCard[] }>('/api/items')).items,
    item: (itemId) => request<ItemReadView>(`/api/items/${encodeURIComponent(itemId)}`),
    seedTier0Items: () =>
      request<SeedTier0Result>('/api/items/seed-tier0', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    itemsView: () => request<{ items: BoardCard[]; features: ItemsFeaturesSummary }>('/api/items'),
    selectUnit: (nodeIds, featureIds = []) =>
      request<SelectUnitResult>('/api/items/select', {
        method: 'POST',
        body: JSON.stringify({
          nodeIds: [...nodeIds],
          ...(featureIds.length === 0 ? {} : { featureIds: [...featureIds] }),
        }),
      }),
    features: () => request<{ features: DiscoveredFeatureView[] }>('/api/features'),
    discovery: () => request<DiscoveryView>('/api/discovery'),
    runDiscovery: () =>
      request<{ record: DiscoveryRecord }>('/api/discovery/run', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    selectCapability: (capabilityId) =>
      request<CapabilitySelection>('/api/discovery/select', {
        method: 'POST',
        body: JSON.stringify({ capabilityId }),
      }),
    previewScopePlan: (input) =>
      request<ScopePlanPreviewResult>('/api/scope-plans/preview', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    amendScopePlan: (input) =>
      request<ScopePlanMutationResult>('/api/scope-plans/amend', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    scopePlans: () => request<{ plans: ScopePlanSummaryView[] }>('/api/scope-plans'),
    scopePlan: (planId) =>
      request<{ plan: ScopePlanDetailView; drift: ScopePlanDriftView }>(
        `/api/scope-plans/${encodeURIComponent(planId)}`,
      ),
    approveScopePlan: (planId, input) =>
      request<ScopePlanMutationResult>(`/api/scope-plans/${encodeURIComponent(planId)}/approve`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    createScopePlan: (planId, input) =>
      request<ScopePlanMutationResult>(`/api/scope-plans/${encodeURIComponent(planId)}/create`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    events: (limit = 25) => request<EventsPage>(`/api/events?limit=${limit}`),
    skipItem: async (itemId, input) =>
      (
        await request<{ card: BoardCard | null }>(`/api/items/${encodeURIComponent(itemId)}/skip`, {
          method: 'POST',
          body: JSON.stringify(input),
        })
      ).card,
    absorbItem: (itemId, input) =>
      request<AbsorptionMutationResult>(`/api/items/${encodeURIComponent(itemId)}/absorb`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    disposeAbsorbedItem: (itemId, input) =>
      request<AbsorptionMutationResult>(
        `/api/items/${encodeURIComponent(itemId)}/dispose-absorbed`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    setItemWho: (itemId, input) =>
      request<WhoResult>(`/api/items/${encodeURIComponent(itemId)}/who`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    editItem: async (itemId, input) =>
      (
        await request<{ card: BoardCard | null }>(`/api/items/${encodeURIComponent(itemId)}`, {
          method: 'PATCH',
          body: JSON.stringify(input),
        })
      ).card,
    approveException: async (itemId, input) =>
      (
        await request<{ card: BoardCard | null }>(
          `/api/board/${encodeURIComponent(itemId)}/approve-exception`,
          { method: 'POST', body: JSON.stringify(input) },
        )
      ).card,
    approveInapplicability: async (itemId, input) =>
      (
        await request<{ card: BoardCard | null }>(
          `/api/board/${encodeURIComponent(itemId)}/approve-inapplicability`,
          { method: 'POST', body: JSON.stringify(input) },
        )
      ).card,
    approveLeanness: async (itemId, input) =>
      (
        await request<{ card: BoardCard | null }>(
          `/api/board/${encodeURIComponent(itemId)}/approve-leanness`,
          { method: 'POST', body: JSON.stringify(input) },
        )
      ).card,
    confirmDone: async (itemId, input) =>
      (
        await request<{ card: BoardCard | null }>(
          `/api/board/${encodeURIComponent(itemId)}/confirm-done`,
          { method: 'POST', body: JSON.stringify(input) },
        )
      ).card,
    checklist: () => request<ChecklistView>('/api/checklist'),
    addChecklistEntry: async (input) =>
      (
        await request<{ entry: ChecklistEntry | null }>('/api/checklist', {
          method: 'POST',
          body: JSON.stringify(input),
        })
      ).entry,
    renameChecklistEntry: async (entryId, by, title, expectedRevision) =>
      (
        await request<{ entry: ChecklistEntry | null }>(
          `/api/checklist/${encodeURIComponent(entryId)}/rename`,
          { method: 'POST', body: JSON.stringify({ by, title, expectedRevision }) },
        )
      ).entry,
    moveChecklistEntry: async (entryId, by, parentId, expectedRevision) =>
      (
        await request<{ entry: ChecklistEntry | null }>(
          `/api/checklist/${encodeURIComponent(entryId)}/move`,
          { method: 'POST', body: JSON.stringify({ by, parentId, expectedRevision }) },
        )
      ).entry,
    linkChecklistEntry: async (entryId, by, link, expectedRevision) =>
      (
        await request<{ entry: ChecklistEntry | null }>(
          `/api/checklist/${encodeURIComponent(entryId)}/link`,
          { method: 'POST', body: JSON.stringify({ by, ...link, expectedRevision }) },
        )
      ).entry,
    removeChecklistEntry: async (entryId, by, expectedRevision) =>
      request<{ removed: string }>(`/api/checklist/${encodeURIComponent(entryId)}/remove`, {
        method: 'POST',
        body: JSON.stringify({ by, expectedRevision }),
      }),
    tickChecklistEntry: async (entryId, input) =>
      (
        await request<{ entry: ChecklistEntry | null }>(
          `/api/checklist/${encodeURIComponent(entryId)}/tick`,
          { method: 'POST', body: JSON.stringify(input) },
        )
      ).entry,
    previewChecklistPaste: (text) =>
      request<ChecklistPastePreview>('/api/checklist/paste-preview', {
        method: 'POST',
        body: JSON.stringify({ text }),
      }),
    confirmChecklistPaste: async (entries, expectedChecklistRevision, by) =>
      (
        await request<{ entries: ChecklistEntry[] }>('/api/checklist/paste-confirm', {
          method: 'POST',
          body: JSON.stringify({ by, entries, expectedChecklistRevision }),
        })
      ).entries,
    criteria: (itemId) =>
      request<CriteriaView>(`/api/items/${encodeURIComponent(itemId)}/criteria`),
    saveCriteriaDraft: (itemId, input) =>
      request<CriteriaView>(`/api/items/${encodeURIComponent(itemId)}/criteria`, {
        method: 'PUT',
        body: JSON.stringify(input),
      }),
    waiveAdvisorNote: (itemId, noteId, input) =>
      request<CriteriaView>(
        `/api/items/${encodeURIComponent(itemId)}/criteria/notes/${encodeURIComponent(noteId)}/waive`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    convertAdvisorNote: (itemId, noteId, input) =>
      request<CriteriaView>(
        `/api/items/${encodeURIComponent(itemId)}/criteria/notes/${encodeURIComponent(noteId)}/convert`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    approveCriteria: (itemId, input) =>
      request<CriteriaView>(`/api/items/${encodeURIComponent(itemId)}/criteria/approve`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    attachAdvisorNotes: (itemId, input) =>
      request<CriteriaView>(`/api/items/${encodeURIComponent(itemId)}/criteria/notes/attach`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    queue: () => request<QueueView>('/api/queue'),
    enqueueItem: async (itemId) =>
      request<QueueEntryView>(`/api/queue/${encodeURIComponent(itemId)}/enqueue`, {
        method: 'POST',
      }),
    removeQueuedItem: (itemId) =>
      request<QueueRemoval>(`/api/queue/${encodeURIComponent(itemId)}`, { method: 'DELETE' }),
    queueJobSheet: (itemId) =>
      request<QueueJobSheetView>(`/api/queue/${encodeURIComponent(itemId)}/job-sheet`),
    previewQueueHandOff: async (itemId, input) =>
      (
        await request<{ handOff: QueueHandOff }>(
          `/api/queue/${encodeURIComponent(itemId)}/preview`,
          { method: 'POST', body: JSON.stringify(input) },
        )
      ).handOff,
    assignQueuedItem: (itemId, input) =>
      request<QueueAssignResult>(`/api/queue/${encodeURIComponent(itemId)}/assign`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    releaseQueuedItem: async (itemId, input = {}) =>
      (
        await request<{ entry: QueueEntryView }>(
          `/api/queue/${encodeURIComponent(itemId)}/release`,
          {
            method: 'POST',
            body: JSON.stringify(input),
          },
        )
      ).entry,
    // Proposal review keys are <run id>/<proposal id>; the route carries
    // the two parts as its own path segments, like the other resources.
    reviewQueue: () => request<ReviewQueueView>('/api/review'),
    reviewProposal: async (key) => {
      const [runId, proposalId] = splitProposalKey(key)
      return (
        await request<{ proposal: ReviewProposalView }>(
          `/api/review/${encodeURIComponent(runId)}/${encodeURIComponent(proposalId)}`,
        )
      ).proposal
    },
    decideProposal: async (key, input) => {
      const [runId, proposalId] = splitProposalKey(key)
      return request<ReviewDecisionResult>(
        `/api/review/${encodeURIComponent(runId)}/${encodeURIComponent(proposalId)}/decide`,
        { method: 'POST', body: JSON.stringify(input) },
      )
    },
    editProposal: async (key, input) => {
      const [runId, proposalId] = splitProposalKey(key)
      return (
        await request<{ proposal: ReviewProposalView }>(
          `/api/review/${encodeURIComponent(runId)}/${encodeURIComponent(proposalId)}/edit`,
          { method: 'POST', body: JSON.stringify(input) },
        )
      ).proposal
    },
    completeProposal: async (key) => {
      const [runId, proposalId] = splitProposalKey(key)
      return request<ReviewCompletionResult>(
        `/api/review/${encodeURIComponent(runId)}/${encodeURIComponent(proposalId)}/complete`,
        { method: 'POST', body: JSON.stringify({}) },
      )
    },
    jobs: (query = {}) => {
      const params = new URLSearchParams()
      if (query.limit !== undefined) params.set('limit', String(query.limit))
      if (query.offset !== undefined) params.set('offset', String(query.offset))
      if (query.state !== undefined) params.set('state', query.state)
      const suffix = params.toString()
      return request<JobListPage>(suffix === '' ? '/api/jobs' : `/api/jobs?${suffix}`)
    },
    tickets: (query = {}) => {
      const params = new URLSearchParams()
      if (query.tab !== undefined && query.tab !== 'all') params.set('tab', query.tab)
      if (query.q !== undefined && query.q.trim() !== '') params.set('q', query.q.trim())
      if (query.kind !== undefined && query.kind !== 'all') params.set('kind', query.kind)
      if (query.label !== undefined && query.label.trim() !== '') {
        params.set('label', query.label.trim())
      }
      const suffix = params.toString() === '' ? '' : `?${params.toString()}`
      return request<TicketsLedgerView>(`/api/tickets${suffix}`)
    },
    ticket: (number) => request<TicketDetailView>(`/api/tickets/${number}`),
    ticketLinkPreview: (number, itemId) =>
      request<TicketLinkPreviewView>(
        `/api/tickets/${number}/link-preview?item=${encodeURIComponent(itemId)}`,
      ),
  }
}

/** Split a proposal key at its last slash into the route's two segments. */
function splitProposalKey(key: string): [string, string] {
  const slash = key.lastIndexOf('/')
  if (slash <= 0 || slash === key.length - 1) return [key, '']
  return [key.slice(0, slash), key.slice(slash + 1)]
}
