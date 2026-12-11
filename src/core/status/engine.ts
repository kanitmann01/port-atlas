import type { PortItem, TicketFacts, TicketKind } from '../../shared/contracts.ts'
import type { Status } from '../../shared/vocab.ts'
import { STATUSES } from '../../shared/vocab.ts'

/*
 * Status rules, first match wins. Later agents should cite these numbers.
 *
 *  1. statusOverride present: that status. A human decision wins over all.
 *  2. Skipped: item parity is `replaced` (always), or decisionRefs is non-empty,
 *     or a linked issue was closed as `not_planned`. The last two apply only
 *     when no link has parity `full`.
 *  3. verification present: verified. Only a human with evidence produces it;
 *     a closed ticket or a green test run never does.
 *  4. Any linked pull request open: inreview.
 *  5. Any linked issue open: inport when at least one open linked issue carries
 *     a start signal (`ready-for-agent` or `ready-for-human`), else planned.
 *  6. At least one linked ticket and none open: ported when some link has parity
 *     `full`, otherwise missing.
 *  7. No linked ticket: ported when some link has parity `full`; otherwise
 *     unassessed when reviewedAt is absent and links is empty; otherwise missing.
 */

/** Labels that say an open issue is ready to be worked on. */
export const START_SIGNAL_LABELS = ['ready-for-agent', 'ready-for-human'] as const

export interface StatusResult {
  status: Status
  reason: string
}

interface LinkedTicket {
  number: number
  kind: TicketKind
  state: 'open' | 'closed' | 'merged'
  stateReason?: 'completed' | 'not_planned'
  labels: readonly string[]
}

function ticketName(ticket: LinkedTicket): string {
  return `${ticket.kind === 'pr' ? 'Pull request' : 'Issue'} #${ticket.number}`
}

function startSignal(ticket: LinkedTicket): string | undefined {
  return ticket.labels.find((label) => (START_SIGNAL_LABELS as readonly string[]).includes(label))
}

/**
 * Derive an item's status from its own fields and the GitHub facts for the
 * tickets it references. Facts missing for a referenced ticket are treated as
 * open, so an incomplete sync never reports an item as ported.
 */
export function deriveStatus(item: PortItem, tickets: readonly TicketFacts[]): StatusResult {
  const facts = new Map<number, TicketFacts>()
  for (const ticket of tickets) facts.set(ticket.number, ticket)
  const linked: LinkedTicket[] = item.tickets.map((ref) => {
    const fact = facts.get(ref.number)
    if (fact === undefined) {
      return { number: ref.number, kind: ref.kind, state: 'open', labels: [] }
    }
    const ticket: LinkedTicket = {
      number: fact.number,
      kind: fact.kind,
      state: fact.state,
      labels: fact.labels,
    }
    if (fact.stateReason !== undefined) ticket.stateReason = fact.stateReason
    return ticket
  })
  const hasFullLink = item.links.some((link) => link.parity === 'full')

  // 1. Human override.
  if (item.statusOverride !== undefined) {
    const override = item.statusOverride
    return {
      status: override.status,
      reason: `Status set to ${override.status} by ${override.by}: ${override.reason}`,
    }
  }

  // 2. Skipped, unless a full port link makes the skip moot.
  if (item.parity === 'replaced') {
    return { status: 'skipped', reason: 'Parity is replaced.' }
  }
  const decisions = item.decisionRefs ?? []
  const notPlanned = linked.find(
    (ticket) =>
      ticket.kind === 'issue' && ticket.state === 'closed' && ticket.stateReason === 'not_planned',
  )
  if (!hasFullLink) {
    if (decisions.length > 0) {
      return { status: 'skipped', reason: `Skipped by decision ${decisions[0]}.` }
    }
    if (notPlanned !== undefined) {
      return { status: 'skipped', reason: `${ticketName(notPlanned)} was closed as not planned.` }
    }
  }

  // 3. A human verified the port.
  if (item.verification !== undefined) {
    return { status: 'verified', reason: `Verified by ${item.verification.by}.` }
  }

  // 4. Work is under review.
  const openPr = linked.find((ticket) => ticket.kind === 'pr' && ticket.state === 'open')
  if (openPr !== undefined) {
    return { status: 'inreview', reason: `${ticketName(openPr)} is open.` }
  }

  // 5. Work is in the port or still planned.
  const openIssue = linked.find((ticket) => ticket.kind === 'issue' && ticket.state === 'open')
  if (openIssue !== undefined) {
    const ready = linked.find(
      (ticket) =>
        ticket.kind === 'issue' && ticket.state === 'open' && startSignal(ticket) !== undefined,
    )
    if (ready !== undefined) {
      const audience = startSignal(ready) === 'ready-for-human' ? 'a human' : 'an agent'
      return { status: 'inport', reason: `${ticketName(ready)} is open and ready for ${audience}.` }
    }
    return { status: 'planned', reason: `${ticketName(openIssue)} is open.` }
  }

  // 6. Tickets exist but none is open.
  if (linked.length > 0) {
    if (hasFullLink) {
      return { status: 'ported', reason: 'All linked tickets are closed and the port is full.' }
    }
    return {
      status: 'missing',
      reason: 'All linked tickets are closed but the port is not full.',
    }
  }

  // 7. No tickets at all.
  if (hasFullLink) {
    return { status: 'ported', reason: 'A port link is full.' }
  }
  if (item.reviewedAt === undefined && item.links.length === 0) {
    return { status: 'unassessed', reason: 'Not reviewed yet.' }
  }
  return { status: 'missing', reason: 'Reviewed but no full port link.' }
}

function isDone(status: Status): boolean {
  return status === 'ported' || status === 'verified'
}

/**
 * Roll child statuses up to a parent. Any child outside Done and Skipped gives
 * the least advanced of them; otherwise all Skipped gives skipped, and any Done
 * child gives verified only when every Done child is verified, else ported.
 * A mix of Done and Skipped follows the Done children, since skipped work does
 * not hold the parent back. No children gives undefined.
 */
export function rollUpStatus(childStatuses: readonly Status[]): Status | undefined {
  if (childStatuses.length === 0) return undefined
  const pending = childStatuses.filter((status) => !isDone(status) && status !== 'skipped')
  if (pending.length > 0) {
    return pending.reduce((least, status) =>
      STATUSES.indexOf(status) < STATUSES.indexOf(least) ? status : least,
    )
  }
  const done = childStatuses.filter(isDone)
  if (done.length === 0) return 'skipped'
  return done.every((status) => status === 'verified') ? 'verified' : 'ported'
}
