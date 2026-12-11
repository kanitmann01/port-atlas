import { describe, expect, it } from 'vitest'
import type { PortItem, TicketFacts } from '../../shared/contracts.ts'
import type { Status } from '../../shared/vocab.ts'
import { deriveStatus, rollUpStatus } from './engine.ts'

const ISO = '2026-12-10T09:30:00.000Z'

const fullLink = {
  targetId: 'nexuus-bot:IpcChannel/ask:start',
  parity: 'full' as const,
  provenance: 'confirmed' as const,
}

const partialLink = { ...fullLink, parity: 'partial' as const }

const baseItem: PortItem = {
  schemaVersion: 1,
  id: 'F-012',
  title: 'Ask flow',
  area: 'Ask',
  parity: 'none',
  sourceNodeIds: ['agent-desk:Route/api/ask'],
  links: [],
  tickets: [],
}

function item(overrides: Partial<PortItem> = {}): PortItem {
  return { ...baseItem, ...overrides }
}

function issue(number: number, overrides: Partial<TicketFacts> = {}): TicketFacts {
  return { number, kind: 'issue', state: 'open', labels: [], ...overrides }
}

function pr(number: number, overrides: Partial<TicketFacts> = {}): TicketFacts {
  return { number, kind: 'pr', state: 'open', labels: [], ...overrides }
}

interface StatusRow {
  name: string
  item: PortItem
  tickets: TicketFacts[]
  status: Status
  reason?: RegExp
}

const STATUS_ROWS: StatusRow[] = [
  {
    name: 'rule 1: a human override wins over everything',
    item: item({
      parity: 'replaced',
      statusOverride: {
        status: 'planned',
        reason: 'waiting on the provider',
        by: 'Dana',
        at: ISO,
      },
    }),
    tickets: [],
    status: 'planned',
    reason: /Dana.*waiting on the provider/,
  },
  {
    name: 'rule 2: replaced parity is skipped even with a full link',
    item: item({ parity: 'replaced', links: [fullLink] }),
    tickets: [],
    status: 'skipped',
    reason: /replaced/i,
  },
  {
    name: 'rule 2: a decision reference skips when no link is full',
    item: item({ decisionRefs: ['shared:Decision/adr-012'], links: [partialLink] }),
    tickets: [],
    status: 'skipped',
    reason: /adr-012/,
  },
  {
    name: 'rule 2: an issue closed as not planned skips',
    item: item({ tickets: [{ number: 12, kind: 'issue' }] }),
    tickets: [issue(12, { state: 'closed', stateReason: 'not_planned' })],
    status: 'skipped',
    reason: /#12.*not planned/,
  },
  {
    name: 'rule 2: a decision does not skip when a link is full',
    item: item({ decisionRefs: ['shared:Decision/adr-012'], links: [fullLink] }),
    tickets: [],
    status: 'ported',
    reason: /full/,
  },
  {
    name: 'rule 3: verification wins over an open pull request',
    item: item({
      verification: { evidence: ['manual click through'], by: 'Dana', at: ISO },
      tickets: [{ number: 260, kind: 'pr' }],
    }),
    tickets: [pr(260)],
    status: 'verified',
    reason: /Dana/,
  },
  {
    name: 'rule 4: an open pull request is in review',
    item: item({ tickets: [{ number: 260, kind: 'pr' }] }),
    tickets: [pr(260)],
    status: 'inreview',
    reason: /Pull request #260 is open/,
  },
  {
    name: 'rule 4 beats rule 5 when a pull request and an issue are open',
    item: item({
      tickets: [
        { number: 260, kind: 'pr' },
        { number: 12, kind: 'issue' },
      ],
    }),
    tickets: [pr(260), issue(12, { labels: ['ready-for-agent'] })],
    status: 'inreview',
  },
  {
    name: 'rule 5: a ready-for-agent issue is in the port',
    item: item({ tickets: [{ number: 12, kind: 'issue' }] }),
    tickets: [issue(12, { labels: ['ready-for-agent'] })],
    status: 'inport',
    reason: /#12.*ready for an agent/,
  },
  {
    name: 'rule 5: a ready-for-human issue is in the port',
    item: item({ tickets: [{ number: 12, kind: 'issue' }] }),
    tickets: [issue(12, { labels: ['ready-for-human'] })],
    status: 'inport',
    reason: /#12.*ready for a human/,
  },
  {
    name: 'rule 5: an open issue without a start signal is planned',
    item: item({ tickets: [{ number: 12, kind: 'issue' }] }),
    tickets: [issue(12, { labels: ['bug'] })],
    status: 'planned',
    reason: /Issue #12 is open/,
  },
  {
    name: 'rule 6: closed tickets with a full link are ported, never verified',
    item: item({ links: [fullLink], tickets: [{ number: 260, kind: 'pr' }] }),
    tickets: [pr(260, { state: 'merged', mergedAt: ISO })],
    status: 'ported',
    reason: /closed/,
  },
  {
    name: 'rule 6: closed tickets without a full link are missing',
    item: item({ links: [partialLink], tickets: [{ number: 12, kind: 'issue' }] }),
    tickets: [issue(12, { state: 'closed', stateReason: 'completed' })],
    status: 'missing',
  },
  {
    name: 'rule 7: no tickets with a full link is ported',
    item: item({ links: [fullLink] }),
    tickets: [],
    status: 'ported',
  },
  {
    name: 'rule 7: an unreviewed item with no links is unassessed',
    item: item(),
    tickets: [],
    status: 'unassessed',
    reason: /Not reviewed/,
  },
  {
    name: 'rule 7: a reviewed item with no links is missing',
    item: item({ reviewedAt: ISO }),
    tickets: [],
    status: 'missing',
  },
  {
    name: 'rule 7: a partial link with no tickets is missing',
    item: item({ links: [partialLink] }),
    tickets: [],
    status: 'missing',
  },
  {
    name: 'a referenced ticket without synced facts counts as open',
    item: item({ tickets: [{ number: 99, kind: 'issue' }] }),
    tickets: [],
    status: 'planned',
    reason: /#99/,
  },
]

describe('deriveStatus', () => {
  it.each(STATUS_ROWS)('$name', ({ item: portItem, tickets, status, reason }) => {
    const result = deriveStatus(portItem, tickets)
    expect(result.status).toBe(status)
    if (reason !== undefined) expect(result.reason).toMatch(reason)
  })
})

describe('rollUpStatus', () => {
  const rows: Array<{ children: Status[]; expected: Status | undefined }> = [
    { children: [], expected: undefined },
    { children: ['verified'], expected: 'verified' },
    { children: ['ported'], expected: 'ported' },
    { children: ['ported', 'verified'], expected: 'ported' },
    { children: ['verified', 'skipped'], expected: 'verified' },
    { children: ['ported', 'skipped'], expected: 'ported' },
    { children: ['inreview', 'planned'], expected: 'planned' },
    { children: ['inport', 'inreview'], expected: 'inport' },
    { children: ['inreview', 'missing'], expected: 'missing' },
    { children: ['unassessed', 'verified'], expected: 'unassessed' },
    { children: ['skipped', 'skipped'], expected: 'skipped' },
  ]
  it.each(rows)('rolls $children up to $expected', ({ children, expected }) => {
    expect(rollUpStatus(children)).toBe(expected)
  })
})
