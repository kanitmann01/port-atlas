import { join } from 'node:path'
import type { DecisionRefRecord, ItemWho, PortItem } from '../../shared/contracts.ts'
import {
  gateRecordRefusalReason,
  isValidationOnlyAttribution,
} from '../../shared/gate-authority.ts'
import { asJson } from '../../shared/json.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import {
  type AuthorityScope,
  type Authorization,
  authorizeAction,
  eventIdentityFields,
  gateRecordFor,
  type ResolvedIdentity,
} from '../identity/store.ts'
import { requirePortItem, savePortItem } from './items.ts'

/**
 * The Items work-queue writes (ticket #16): skip with a decision reference,
 * who, and non-gate edits. Gate fields (proof, criteria, approvals) are
 * never touched here; they keep their sole writers in the board and
 * criteria stores, with the proof-digest guard on the gate routes. There is
 * no status-override action anywhere: a stored legacy override is display
 * data only and no writer here creates or changes one.
 */

export interface ItemWriteOptions {
  registryDir: string
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
  /** Actual identity bound by the server/CLI (D38); absent keeps legacy direct calls. */
  identity?: string | ResolvedIdentity | undefined
}

function authorizeItem(
  options: ItemWriteOptions,
  action: AuthorityScope,
  by: string,
): Authorization | null {
  if (options.identity === undefined) return null
  const identityId = typeof options.identity === 'string' ? options.identity : options.identity.id
  return authorizeAction({
    registryDir: options.registryDir,
    identity: identityId,
    action,
    by,
    ...(options.now === undefined ? {} : { now: options.now() }),
  })
}

function clock(options: ItemWriteOptions): string {
  return (options.now ?? (() => new Date()))().toISOString()
}

function eventLogFor(options: ItemWriteOptions): EventLog {
  return options.eventLog ?? new EventLog(join(options.registryDir, 'events.jsonl'))
}

function record(
  options: ItemWriteOptions,
  kind: string,
  itemId: string,
  actor: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  authorization?: Authorization | null,
): void {
  const fields =
    authorization === null || authorization === undefined
      ? { actor }
      : eventIdentityFields(authorization, { actor, decision: kind })
  eventLogFor(options).append({
    kind,
    subjectId: itemId,
    ...fields,
    time: clock(options),
    before: asJson(before),
    after: asJson(after),
  })
}

export interface RecordItemSkipInput extends ItemWriteOptions {
  itemId: string
  /** The decision this skip rests on; required, and named in the record. */
  decisionRef: string
  by: string
}

/**
 * Record a skip (`s`): append the decision reference to the item's decision
 * references, which the status engine reads as skipped. A skip without a
 * decision reference is rejected and writes nothing, in the item file and
 * in the event log alike.
 */
export function recordItemSkip(input: RecordItemSkipInput): PortItem {
  const authorization = authorizeItem(input, 'scope.reduce', input.by)
  const decisionRef = input.decisionRef.trim()
  if (decisionRef === '') {
    throw new AtlasError({
      code: ATLAS_CODES.itemSkipReferenceRequired,
      message: `Skipping ${input.itemId} needs a decision reference`,
      why: 'a skip rests on a recorded decision, so a skip without its reference would hide why the work was dropped',
      fix: 'Name the decision reference for this skip, then retry',
      preserved: 'the item is unchanged, with no skip recorded and no event appended',
    })
  }
  const item = requirePortItem(input.registryDir, input.itemId)
  const before = [...(item.decisionRefs ?? [])]
  const after = before.includes(decisionRef) ? before : [...before, decisionRef]
  let nextRecords: DecisionRefRecord[] | undefined
  if (authorization !== null) {
    const at = clock(input)
    const gateRecord = gateRecordFor(authorization, {
      at,
      decision: 'item skipped',
    })
    const entry: DecisionRefRecord = {
      decisionRef,
      identityId: authorization.identityId,
      identityKind: authorization.identityKind,
      ...(authorization.validationOnly ? { validationOnly: true } : {}),
      at,
      gateRecord,
    }
    const existing = item.decisionRefRecords ?? []
    if (authorization.validationOnly) {
      const productionRecord = existing.some(
        (record) =>
          record.decisionRef === decisionRef &&
          !isValidationOnlyAttribution(record) &&
          gateRecordRefusalReason(record.gateRecord, 'decision reference') === undefined,
      )
      if (!productionRecord && !before.includes(decisionRef)) {
        const withoutValidationRecord = existing.filter(
          (record) => !(record.decisionRef === decisionRef && isValidationOnlyAttribution(record)),
        )
        nextRecords = [...withoutValidationRecord, entry]
      }
    } else {
      const withoutSameRef = existing.filter((record) => record.decisionRef !== decisionRef)
      nextRecords = [...withoutSameRef, entry]
    }
  }
  const saved = savePortItem(input.registryDir, {
    ...item,
    decisionRefs: after,
    ...(nextRecords === undefined ? {} : { decisionRefRecords: nextRecords }),
  })
  record(
    input,
    'item.skipped',
    item.id,
    input.by,
    { decisionRefs: before },
    { decisionRefs: after },
    authorization,
  )
  return saved
}

export interface SetItemWhoInput extends ItemWriteOptions {
  itemId: string
  who: ItemWho
  by: string
}

/** Set who works an item (`A`): the owner, or an agent (ticket #16). */
export function setItemWho(input: SetItemWhoInput): PortItem {
  const authorization = authorizeItem(input, 'item.edit', input.by)
  if (authorization?.validationOnly === true)
    return requirePortItem(input.registryDir, input.itemId)
  if (input.who !== 'owner' && input.who !== 'agent') {
    throw new AtlasError({
      code: ATLAS_CODES.itemWhoInvalid,
      message: `Who for ${input.itemId} must be owner or agent`,
      why: `the value given was ${input.who}`,
      fix: 'Set who to owner or agent, then retry',
      preserved: 'the item is unchanged',
    })
  }
  const item = requirePortItem(input.registryDir, input.itemId)
  const saved = savePortItem(input.registryDir, { ...item, who: input.who })
  record(
    input,
    'item.whoSet',
    item.id,
    input.by,
    { who: item.who ?? null },
    { who: input.who, repositoryLabel: whoRepositoryLabel(input.who) },
    authorization,
  )
  return saved
}

/** The repository label that offers work to this who (ticket #16). */
export function whoRepositoryLabel(who: ItemWho): string {
  return who === 'owner' ? 'ready-for-human' : 'ready-for-agent'
}

export interface EditItemFieldsInput extends ItemWriteOptions {
  itemId: string
  by: string
  /** Non-gate fields only (`E`); gate fields keep their sole writers. */
  title?: string | undefined
  area?: string | undefined
  who?: ItemWho | undefined
}

/**
 * Edit non-gate fields (`E`): title, area, and who. Proof, criteria, and
 * approvals are gate fields and are never editable through this writer, so
 * an edit here can never manufacture proof or move the criteria gate.
 */
export function editItemFields(input: EditItemFieldsInput): PortItem {
  const authorization = authorizeItem(input, 'item.edit', input.by)
  const item = requirePortItem(input.registryDir, input.itemId)
  if (authorization?.validationOnly === true) return item
  const title = input.title?.trim()
  const area = input.area?.trim()
  const next: PortItem = {
    ...item,
    ...(title === undefined || title === '' ? {} : { title }),
    ...(area === undefined || area === '' ? {} : { area }),
    ...(input.who === undefined ? {} : { who: input.who }),
  }
  if (input.who !== undefined && input.who !== 'owner' && input.who !== 'agent') {
    throw new AtlasError({
      code: ATLAS_CODES.itemWhoInvalid,
      message: `Who for ${input.itemId} must be owner or agent`,
      why: `the value given was ${input.who}`,
      fix: 'Set who to owner or agent, then retry',
      preserved: 'the item is unchanged',
    })
  }
  const saved = savePortItem(input.registryDir, next)
  record(
    input,
    'item.edited',
    item.id,
    input.by,
    { title: item.title, area: item.area, who: item.who ?? null },
    { title: saved.title, area: saved.area, who: saved.who ?? null },
    authorization,
  )
  return saved
}
