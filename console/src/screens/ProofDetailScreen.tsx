import { useCallback, useEffect, useRef, useState } from 'react'
import { inapplicabilityApprovalRefusal } from '../../../src/shared/gate-authority.ts'
import {
  displayedInapplicabilityRationale,
  inapplicabilitySupportIssue,
  isLegacyExtractionGapException,
  isLegacyExtractionGapOutcome,
  type ProofTier,
} from '../../../src/shared/vocab.ts'
import type { ApiClient, ApiError } from '../api/client.ts'
import { ApiError as ApiErrorClass } from '../api/client.ts'
import type {
  AcceptanceCriteria,
  AdvisorNote,
  CriterionEntry,
  GateRecordView,
  IndependentAcceptanceView,
  ItemReadView,
  LeannessNormalized,
  LifecycleStatus,
} from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Icon } from '../kit/Icon.tsx'
import { Select } from '../kit/Select.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { Textarea } from '../kit/Textarea.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import { actingLabel, useActingIdentity } from './use-acting-identity.ts'

const TIER_IDS = ['tier0', 'tier1', 'tier2', 'tier3'] as const satisfies readonly ProofTier[]

const TIER_LABELS = {
  tier0: 'Tier 0 capability',
  tier1: 'Tier 1 component',
  tier2: 'Tier 2 code connections',
  tier3: 'Tier 3 data points',
} as const

const LIFECYCLE_LABELS: Record<LifecycleStatus, string> = {
  unassessed: 'Unassessed',
  missing: 'Missing',
  planned: 'Planned',
  inport: 'In port',
  inreview: 'In review',
  ported: 'Ported',
  verified: 'Verified',
  skipped: 'Skipped',
}

const TIER_OPTIONS: ReadonlyArray<{ value: ProofTier; label: string }> = [
  { value: 'tier0', label: 'Tier 0 capability' },
  { value: 'tier1', label: 'Tier 1 component' },
  { value: 'tier2', label: 'Tier 2 code connections' },
  { value: 'tier3', label: 'Tier 3 data points' },
]

/** One editable criteria entry; evidence is one pointer per line while editing. */
interface EntryDraft {
  /** Stable list identity for editor rows; not part of the saved entry. */
  uid?: string
  id: string
  tier: ProofTier
  currentBehaviour: string
  expectedBehaviour: string
  evidenceText: string
}

let draftCounter = 0

function nextDraftUid(): string {
  draftCounter += 1
  return `draft-${draftCounter}`
}

function draftOf(entry: CriterionEntry): EntryDraft {
  return {
    uid: nextDraftUid(),
    id: entry.id,
    tier: entry.tier,
    currentBehaviour: entry.currentBehaviour,
    expectedBehaviour: entry.expectedBehaviour,
    evidenceText: entry.evidence.join('\n'),
  }
}

function entryOf(draft: EntryDraft): CriterionEntry {
  return {
    id: draft.id.trim(),
    tier: draft.tier,
    currentBehaviour: draft.currentBehaviour.trim(),
    expectedBehaviour: draft.expectedBehaviour.trim(),
    evidence: draft.evidenceText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== ''),
  }
}

function snapshotOf(drafts: readonly EntryDraft[]): string {
  return JSON.stringify(drafts.map(entryOf))
}

function blankDraft(): EntryDraft {
  return {
    uid: nextDraftUid(),
    id: '',
    tier: 'tier2',
    currentBehaviour: '',
    expectedBehaviour: '',
    evidenceText: '',
  }
}

/** A refusal rendered inline: the server anatomy, or a local validation message. */
interface Refusal {
  code: string
  message: string
  why?: string | undefined
  fix?: string | undefined
  preserved?: string | undefined
}

function refusalOf(cause: unknown): Refusal {
  if (cause instanceof ApiErrorClass) {
    return {
      code: cause.code,
      message: cause.message,
      why: cause.why,
      fix: cause.fix,
      preserved: cause.preserved,
    }
  }
  return {
    code: 'LOCAL_VALIDATION',
    message: 'The action did not run. Check the fields, then retry.',
  }
}

interface GateRefusal extends Refusal {
  gateLabel: string
  criteriaRevision: number
  criteriaRecorded: boolean
}

function gateLabelOf(refusal: Refusal, view: ItemReadView | null): string {
  if (refusal.code === 'ATLAS_BOARD_STALE_PROOF_DIGEST') return 'proof digest guard'
  if (refusal.code === 'ATLAS_BOARD_EXCEPTION_UNKNOWN') return 'exception gate'
  if (refusal.code === 'ATLAS_BOARD_ALREADY_CONFIRMED') return 'owner confirmation gate'
  if (refusal.code === 'ATLAS_BOARD_PROOF_MISSING') return 'proof gate'
  if (refusal.code === 'ATLAS_BOARD_GATE_BLOCKED') {
    const gateBlockers = view?.gate.blockers ?? []
    const proofBlockers = view?.board.proofBlockers ?? []
    if (gateBlockers.length > 0 && proofBlockers.length > 0) {
      return 'criteria gate and proof gate'
    }
    if (gateBlockers.length > 0) return 'criteria gate'
    return 'proof gate'
  }
  return 'board gate'
}

function nextStepFor(blocker: string, kind: 'criteria gate' | 'proof gate'): string {
  if (kind === 'criteria gate') {
    if (blocker.includes('advisor note')) {
      return 'convert or waive the named advisor note in the criteria editor, then approve the current criteria revision'
    }
    if (blocker.includes('not approved') || blocker.includes('approval is for revision')) {
      return 'approve the current criteria revision in the criteria editor above, then confirm done again'
    }
    return 'record the missing criteria in the criteria editor above, then approve the current revision'
  }
  if (blocker.includes('without owner approval of its structured support')) {
    return 'approve the genuinely-not-applicable tier in the inapplicability gate below, then confirm done again'
  }
  return 'resolve the named proof blocker with the holding agent, then confirm done again'
}

function gateAttribution(record: GateRecordView | undefined): string | null {
  if (record === undefined) return null
  const parts = [`recorded by ${record.identityId} (${record.identityKind})`]
  if (record.validationOnly === true || record.identityKind === 'validation') {
    parts.push('validation-only, not production owner authorization')
  }
  if (record.delegatedAuthority !== undefined && record.delegatedAuthority !== null) {
    parts.push(`delegated authority ${record.delegatedAuthority}`)
  }
  if (record.workspaceClassification !== undefined) {
    parts.push(`workspace ${record.workspaceClassification}`)
  }
  if (record.evidenceRevision !== undefined) {
    parts.push(`evidence revision ${record.evidenceRevision}`)
  }
  return parts.join(', ')
}

function GateRecordLine({ record }: { record: GateRecordView | undefined }) {
  const text = gateAttribution(record)
  if (text === null) return null
  return (
    <span className="block text-caption text-muted" data-gate-record={record?.identityKind}>
      Stored gate record: {text}.
    </span>
  )
}

export interface ProofDetailScreenProps {
  api: ApiClient
  itemId: string
  onBack(): void
}

/**
 * The proof record (ticket #96): one item inspected in gate order on its
 * own full-screen route, evidence sections first and gate actions last.
 * Behaviour checks, tier conformance, exceptions and leanness are read
 * before any gate control; the criteria editor on this surface is the
 * only place criteria move (draft, attach, convert, waive, approve);
 * the gate actions carry the digest the item read route issued, so
 * a refusal (stale digest or closed gate) renders inline with its
 * anatomy and no typed work is lost. Reading order is the tab order:
 * headings and fields follow the visual order, with no key handlers
 * hijacking the editor (typing in a field never triggers list keys).
 */
export function ProofDetailScreen({ api, itemId, onBack }: ProofDetailScreenProps) {
  const actingIdentity = useActingIdentity(api)
  const actingBy = actingIdentity.id
  const actingText = actingLabel(actingIdentity)
  const [data, setData] = useState<ItemReadView | null>(null)
  const dataRef = useRef<ItemReadView | null>(null)
  const [loadError, setLoadError] = useState<ApiError | null>(null)
  const [reloadError, setReloadError] = useState<Refusal | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [gateRefusal, setGateRefusal] = useState<GateRefusal | null>(null)
  const [absorptionDecision, setAbsorptionDecision] = useState('')
  const [absorptionNotice, setAbsorptionNotice] = useState<string | null>(null)
  const [absorptionRefusal, setAbsorptionRefusal] = useState<Refusal | null>(null)

  const [entriesDraft, setEntriesDraft] = useState<EntryDraft[]>([])
  const [loadedSnapshot, setLoadedSnapshot] = useState('[]')
  const [loadedRevision, setLoadedRevision] = useState(0)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [criteriaRefusal, setCriteriaRefusal] = useState<Refusal | null>(null)
  const [staleCurrent, setStaleCurrent] = useState<AcceptanceCriteria | null>(null)
  const [criteriaNotice, setCriteriaNotice] = useState<string | null>(null)

  const [attachId, setAttachId] = useState('')
  const [attachText, setAttachText] = useState('')
  const [attachEvidence, setAttachEvidence] = useState('')
  const [attachRefusal, setAttachRefusal] = useState<Refusal | null>(null)
  const [waiveReasons, setWaiveReasons] = useState<Record<string, string>>({})
  const [convertChoices, setConvertChoices] = useState<Record<string, string>>({})
  const [convertDrafts, setConvertDrafts] = useState<Record<string, EntryDraft>>({})

  const draftDirty = snapshotOf(entriesDraft) !== loadedSnapshot

  const seedEditor = useCallback((view: ItemReadView) => {
    const drafts = (view.criteria?.entries ?? []).map(draftOf)
    setEntriesDraft(drafts)
    setLoadedSnapshot(snapshotOf(drafts))
    setLoadedRevision(view.criteriaRevision ?? 0)
    setFieldErrors({})
  }, [])

  const applyView = useCallback(
    (view: ItemReadView, seed: boolean) => {
      dataRef.current = view
      setData(view)
      if (seed) seedEditor(view)
    },
    [seedEditor],
  )

  const load = useCallback(
    async (mode: 'initial' | 'reread' | 'afterWrite' | 'afterGate') => {
      try {
        const view = await api.item(itemId)
        const seed = mode !== 'afterGate'
        applyView(view, seed)
        setLoadError(null)
        setReloadError(null)
        if (mode === 'reread') {
          setGateRefusal(null)
          setCriteriaRefusal(null)
          setStaleCurrent(null)
          setCriteriaNotice(null)
        }
        if (mode === 'afterWrite') {
          setCriteriaRefusal(null)
          setStaleCurrent(null)
        }
        return view
      } catch (cause) {
        const refusal = refusalOf(cause)
        if (dataRef.current === null && mode === 'initial') {
          setLoadError(cause instanceof ApiErrorClass ? cause : (cause as ApiError))
        } else {
          setReloadError(refusal)
        }
        return null
      }
    },
    [api, applyView, itemId],
  )

  useEffect(() => {
    dataRef.current = null
    setData(null)
    void load('initial')
  }, [load])

  const retry = useCallback(async (): Promise<void> => {
    setRetrying(true)
    try {
      await load(dataRef.current === null ? 'initial' : 'reread')
    } finally {
      setRetrying(false)
    }
  }, [load])

  const currentRevision = (): number => dataRef.current?.criteriaRevision ?? loadedRevision

  const updateEntry = (index: number, patch: Partial<EntryDraft>): void => {
    setEntriesDraft((current) =>
      current.map((draft, draftIndex) => (draftIndex === index ? { ...draft, ...patch } : draft)),
    )
    setFieldErrors((current) => {
      const next = { ...current }
      for (const field of Object.keys(next)) {
        if (field.startsWith(`entry-${index}-`)) delete next[field]
      }
      return next
    })
  }

  const saveDraft = async (): Promise<void> => {
    const errors: Record<string, string> = {}
    const seenIds = new Set<string>()
    entriesDraft.forEach((draft, index) => {
      if (draft.id.trim() === '') {
        errors[`entry-${index}-id`] = 'Give the criterion an id, then save again.'
      } else if (seenIds.has(draft.id.trim())) {
        errors[`entry-${index}-id`] = `Criterion id ${draft.id.trim()} is used twice.`
      }
      seenIds.add(draft.id.trim())
      if (draft.currentBehaviour.trim() === '') {
        errors[`entry-${index}-currentBehaviour`] =
          'Say what the old behaviour is, then save again.'
      }
      if (draft.expectedBehaviour.trim() === '') {
        errors[`entry-${index}-expectedBehaviour`] =
          'Say what the new behaviour must do, then save again.'
      }
    })
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors)
      return
    }
    setPendingKey('save-draft')
    try {
      const saved = await api.saveCriteriaDraft(itemId, {
        expectedRevision: loadedRevision,
        entries: entriesDraft.map(entryOf),
      })
      setCriteriaNotice(
        `Saved criteria revision ${saved.criteria?.revision ?? '-'} as ${actingText}. Approval is cleared until the current revision is approved again.`,
      )
      await load('afterWrite')
    } catch (cause) {
      const refusal = refusalOf(cause)
      setCriteriaRefusal(refusal)
      if (cause instanceof ApiErrorClass && cause.status === 409) {
        try {
          const current = await api.criteria(itemId)
          setStaleCurrent(current.criteria)
        } catch {
          setStaleCurrent(null)
        }
      }
    } finally {
      setPendingKey(null)
    }
  }

  const loadCurrentIntoEditor = (): void => {
    if (staleCurrent === null) return
    const drafts = staleCurrent.entries.map(draftOf)
    setEntriesDraft(drafts)
    setLoadedSnapshot(snapshotOf(drafts))
    setLoadedRevision(staleCurrent.revision)
    setFieldErrors({})
    setStaleCurrent(null)
    setCriteriaRefusal(null)
    setCriteriaNotice(
      `The editor now holds the current criteria revision ${staleCurrent.revision}. Re-apply your changes against it, then save.`,
    )
  }

  const runCriteriaWrite = async (
    key: string,
    notice: string,
    write: () => Promise<unknown>,
  ): Promise<void> => {
    setPendingKey(key)
    try {
      await write()
      setCriteriaNotice(notice)
      await load('afterWrite')
    } catch (cause) {
      setCriteriaRefusal(refusalOf(cause))
    } finally {
      setPendingKey(null)
    }
  }

  const approveCriteriaAction = (): void => {
    void runCriteriaWrite('approve-criteria', `Criteria approved as ${actingText}.`, () =>
      api.approveCriteria(itemId, { expectedRevision: currentRevision(), by: actingBy }),
    )
  }

  const waiveNote = (note: AdvisorNote): void => {
    const reason = (waiveReasons[note.id] ?? '').trim()
    void runCriteriaWrite(
      `waive-${note.id}`,
      `Waived advisor note ${note.id} as ${actingText}.`,
      () =>
        api.waiveAdvisorNote(itemId, note.id, {
          expectedRevision: currentRevision(),
          by: actingBy,
          ...(reason === '' ? {} : { reason }),
        }),
    )
  }

  const convertDraftOf = (noteId: string): EntryDraft => convertDrafts[noteId] ?? blankDraft()

  const convertNote = (note: AdvisorNote): void => {
    const draft = convertDraftOf(note.id)
    const newMode =
      draft.id.trim() !== '' ||
      draft.currentBehaviour.trim() !== '' ||
      draft.expectedBehaviour.trim() !== ''
    if (newMode) {
      if (
        draft.id.trim() === '' ||
        draft.currentBehaviour.trim() === '' ||
        draft.expectedBehaviour.trim() === ''
      ) {
        setCriteriaRefusal({
          code: 'LOCAL_VALIDATION',
          message: `Convert advisor note ${note.id} as a new named check, or clear the new check fields and choose an existing criterion.`,
          fix: 'Fill the new check id, current behaviour and expected behaviour, or use an existing criterion instead',
          preserved: 'the criteria editor text is unchanged',
        })
        return
      }
      void runCriteriaWrite(
        `convert-${note.id}`,
        `Converted advisor note ${note.id} to named check ${draft.id.trim()} as ${actingText}.`,
        () =>
          api.convertAdvisorNote(itemId, note.id, {
            expectedRevision: currentRevision(),
            by: actingBy,
            newCriterion: entryOf(draft),
          }),
      )
      return
    }
    const criterionId = convertChoices[note.id] ?? dataRef.current?.criteria?.entries[0]?.id ?? ''
    if (criterionId === '') {
      setCriteriaRefusal({
        code: 'LOCAL_VALIDATION',
        message: 'There is no existing criterion to convert this note to.',
        fix: 'Fill the new named check fields for this note, then convert again',
        preserved: 'the criteria editor text is unchanged',
      })
      return
    }
    void runCriteriaWrite(
      `convert-${note.id}`,
      `Converted advisor note ${note.id} to criterion ${criterionId} as ${actingText}.`,
      () =>
        api.convertAdvisorNote(itemId, note.id, {
          expectedRevision: currentRevision(),
          by: actingBy,
          criterionId,
        }),
    )
  }

  const attachNote = (): void => {
    if (attachId.trim() === '' || attachText.trim() === '') {
      setAttachRefusal({
        code: 'LOCAL_VALIDATION',
        message: 'Name the advisor note and say what it warns about, then attach it again.',
        fix: 'Fill the note id and the note text, then attach again',
        preserved: 'the attach fields keep what you typed',
      })
      return
    }
    setPendingKey('attach-note')
    void (async () => {
      try {
        await api.attachAdvisorNotes(itemId, {
          expectedRevision: currentRevision(),
          notes: [
            {
              id: attachId.trim(),
              text: attachText.trim(),
              ...(attachEvidence.trim() === ''
                ? {}
                : {
                    evidence: attachEvidence
                      .split('\n')
                      .map((line) => line.trim())
                      .filter((line) => line !== ''),
                  }),
            },
          ],
        })
        setAttachId('')
        setAttachText('')
        setAttachEvidence('')
        setAttachRefusal(null)
        setCriteriaNotice(`Attached advisor note ${attachId.trim()} as ${actingText}.`)
        await load('afterWrite')
      } catch (cause) {
        setAttachRefusal(refusalOf(cause))
      } finally {
        setPendingKey(null)
      }
    })()
  }

  const runGate = async (
    key: string,
    action: () => Promise<unknown>,
    notice: string,
  ): Promise<void> => {
    setPendingKey(key)
    try {
      await action()
      setGateRefusal(null)
      setCriteriaNotice(notice)
      await load('afterGate')
    } catch (cause) {
      const refusal = refusalOf(cause)
      const before = dataRef.current
      let revision = before?.criteriaRevision ?? null
      let recorded = revision !== null
      let gateView = before
      try {
        const fresh = await api.item(itemId)
        applyView(fresh, false)
        gateView = fresh
        revision = fresh.criteriaRevision
        recorded = revision !== null
      } catch {
        gateView = before
      }
      setGateRefusal({
        ...refusal,
        gateLabel: gateLabelOf(refusal, gateView),
        criteriaRevision: revision ?? 0,
        criteriaRecorded: recorded,
      })
    } finally {
      setPendingKey(null)
    }
  }

  const disposeAbsorbedItem = async (): Promise<void> => {
    const decisionRef = absorptionDecision.trim()
    if (decisionRef === '') {
      setAbsorptionRefusal({
        code: 'LOCAL_VALIDATION',
        message: 'Disposing an absorbed item needs an owner decision reference.',
        fix: 'Enter the owner decision reference, then dispose again',
        preserved: 'the absorption record is unchanged',
      })
      return
    }
    setPendingKey('dispose-absorbed')
    try {
      await api.disposeAbsorbedItem(itemId, { by: actingBy, decisionRef })
      setAbsorptionRefusal(null)
      setAbsorptionNotice(
        `Absorbed item ${itemId} disposed by owner decision ${decisionRef} as ${actingText}.`,
      )
      setAbsorptionDecision('')
      await load('afterGate')
    } catch (cause) {
      setAbsorptionRefusal(refusalOf(cause))
      try {
        applyView(await api.item(itemId), false)
      } catch {
        // keep the last loaded record
      }
    } finally {
      setPendingKey(null)
    }
  }

  const backBar = (
    <div className="border-b border-rule px-6 py-2 max-[1000px]:px-4">
      <Button variant="quiet" onClick={onBack}>
        <Icon name="arrowLeft" />
        Back to board
      </Button>
    </div>
  )

  if (loadError !== null && data === null) {
    return (
      <div>
        {backBar}
        <div className="px-6 py-5 max-[1000px]:px-4">
          <ErrorPanel
            error={loadError}
            onRetry={() => void retry()}
            retrying={retrying}
            title="The proof detail did not load"
          />
        </div>
      </div>
    )
  }

  if (data === null) {
    return (
      <div>
        {backBar}
        <div className="flex flex-col gap-3 px-6 py-5 max-[1000px]:px-4">
          <h1 className="text-title font-semibold text-text">Proof record for {itemId}</h1>
          <Skeleton rows={8} label="Loading the proof detail" />
        </div>
      </div>
    )
  }

  const view = data
  const proof = view.proof
  const criteria = view.criteria
  const revisionNow = view.criteriaRevision ?? 0
  const digest = view.proofDigest
  const unapprovedExceptions = (proof?.exceptions ?? []).filter(
    (exception) => exception.approver === undefined,
  )
  const leannessOpen =
    proof?.leanness !== undefined &&
    proof.leanness.singleUseHelpers.length > 0 &&
    proof.leanness.breachApprover === undefined
  const inapplicableTiers = (proof?.tiers ?? []).filter(
    (entry) => entry.outcome === 'genuinely-not-applicable',
  )
  const confirmBlockers: Array<{ text: string; kind: 'criteria gate' | 'proof gate' }> = [
    ...view.board.proofBlockers
      .filter((blocker) => blocker !== 'owner confirmation is missing')
      .map((text) => ({ text, kind: 'proof gate' as const })),
    ...view.gate.blockers.map((text) => ({ text, kind: 'criteria gate' as const })),
  ]
  const validationCount = Object.keys(fieldErrors).length

  return (
    <div data-proof-detail={itemId}>
      {backBar}
      <div className="flex flex-col gap-4 px-6 py-5 max-[1000px]:px-4">
        <header className="flex flex-col gap-1">
          <h1 className="text-title font-semibold text-text">Proof record for {itemId}</h1>
          <p className="text-body-sm text-muted">
            {view.item.title} · {view.item.area} · parity {view.item.parity}
          </p>
          <p className="text-body-sm text-text-2">
            {actingIdentity.kind === 'owner'
              ? 'Acting as owner, the single-owner console identity. Gate and criteria actions record who acted, when, and at which criteria revision.'
              : `Acting as ${actingText}${actingIdentity.validationOnly ? ', validation-only simulated actions in a validation workspace' : ''}. Actions record the actual identity, delegated authority when applicable, and the criteria revision; final owner gates require the human owner.`}
          </p>
          {view.approvalAnnotations === undefined ||
          view.approvalAnnotations.length === 0 ? null : (
            <p className="text-body-sm text-muted">
              {view.approvalAnnotations.map((annotation) => annotation.message).join(' ')}
            </p>
          )}
          {view.proof?.validationOnly === true ? (
            <p className="text-body-sm text-bad" data-validation-only="true">
              Validation-only simulation proof: these approvals carry validationOnly marks and never
              count as production owner authorization or Done.
            </p>
          ) : null}
          <p className="text-body-sm break-all text-muted">
            Proof digest issued by the item read route:{' '}
            <span className="font-mono text-text">{digest ?? 'none (no proof recorded)'}</span>
          </p>
          <p className="max-w-[72ch] text-body-sm text-muted">
            The proof digest is a fingerprint of this proof record: checks, tier conformance,
            exceptions and leanness, without the owner approvals (approving an exception, a leanness
            breach or done never changes it). It changes when new proof is returned for this item,
            because the proof you are judging is no longer the proof on record. Every gate action
            below carries the digest read here, and a stale digest is refused before anything is
            written, so an approval can never land on proof you did not see. If a gate action is
            refused as stale, re-read the proof above and act again; on the command line the same
            fingerprint is the value `atlas item confirm-done --proof-digest` asks for, from `atlas
            status --item {itemId}`.
          </p>
          <div>
            <Button onClick={() => void load('reread')} pending={retrying}>
              <Icon name="refresh" />
              Re-read proof
            </Button>
          </div>
        </header>

        {reloadError === null ? null : (
          <section
            aria-label="Re-read failed"
            className="flex flex-wrap items-center gap-2 rounded-card border border-bad bg-surface px-3 py-2"
          >
            <Icon name="alert" className="text-bad" />
            <p className="text-body-sm text-text">
              Could not re-read the proof ({reloadError.message}). The proof on screen is from the
              last successful read.
            </p>
            <Button onClick={() => void retry()} pending={retrying}>
              <Icon name="refresh" />
              Re-read proof
            </Button>
          </section>
        )}

        {criteriaNotice === null ? null : (
          <p role="status" className="text-body-sm text-text-2">
            {criteriaNotice}
          </p>
        )}

        <section aria-labelledby="proof-behaviour" className="flex flex-col gap-2">
          <h2 id="proof-behaviour" className="text-body font-semibold text-text">
            Behaviour checks
          </h2>
          {proof === null ? (
            <Blocker
              text="Blocker: no proof record is recorded for this item, so there are no behaviour checks to read."
              next={`Next step: once the assigned agent has ported this item, run atlas run prove --item ${itemId} to generate the proof record from the target test run, then re-read this record.`}
            />
          ) : proof.behaviourChecks.length === 0 ? (
            <Blocker
              text="Blocker: no behaviour checks recorded on the returned proof."
              next={`Next step: check the ported code, then run atlas run prove --item ${itemId} again so the returned proof carries behaviour checks with their evidence.`}
            />
          ) : (
            <ul className="flex list-none flex-col gap-1.5 p-0">
              {proof.behaviourChecks.map((check) => (
                <li
                  key={`${check.name}-${check.evidence}`}
                  className="flex flex-wrap items-center gap-2 rounded-control border border-rule bg-surface px-3 py-2"
                >
                  <Icon
                    name={check.result === 'passed' ? 'pass' : 'fail'}
                    className={check.result === 'passed' ? 'text-text' : 'text-bad'}
                  />
                  <span className="text-body-sm font-semibold text-text">
                    {check.result === 'passed' ? 'Passed' : 'Failed'}
                  </span>
                  <span className="text-body-sm text-text">{check.name}</span>
                  <span className="text-caption text-muted">kind {check.kind}</span>
                  <span className="text-caption break-all text-muted">
                    Evidence: {check.evidence}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-labelledby="proof-independent-acceptance" className="flex flex-col gap-2">
          <h2 id="proof-independent-acceptance" className="text-body font-semibold text-text">
            Independent acceptance
          </h2>
          <IndependentAcceptanceDetails
            proofPresent={proof !== null}
            acceptanceRequired={
              proof !== null &&
              (proof.authoritativeValidation !== undefined ||
                (view.authoritativeValidation !== undefined &&
                  view.authoritativeValidation !== null))
            }
            acceptance={proof?.independentAcceptance ?? view.independentAcceptance ?? null}
            itemId={itemId}
          />
        </section>

        <section aria-labelledby="proof-tiers" className="flex flex-col gap-2">
          <h2 id="proof-tiers" className="text-body font-semibold text-text">
            Tier conformance
          </h2>
          {proof === null ? (
            <>
              <Blocker
                text="Blocker: no proof record, so no tier conformance is recorded at any tier (Tier 0 capability, Tier 1 component, Tier 2 code connections, Tier 3 data points)."
                next="Next step: an assigned agent returns proof with a conformance entry per tier."
              />
              <p className="max-w-[72ch] text-body-sm text-muted">
                Each tier entry is judged with one of six outcomes: matched means the new code shows
                the same behaviour as the old at that tier and passes; mismatched means conformance
                contradicts the source and blocks; genuinely-not-applicable means the tier
                structurally does not apply and qualifies only through structured support (a
                tier-matching basis code plus grounded evidence pointers; any displayed rationale is
                the deterministic product string for that basis, and historical free text never
                qualifies), and passes only once the owner approves that structured support below;
                it remains distinct from extraction failure; extraction-unavailable means the tier
                could not be extracted (a product limitation, never an approved match or exception)
                and blocks complete capability conformance and Done; missing means expected
                functionality is absent and blocks; excepted means a deliberate difference recorded
                with its reason, and passes only once the owner approves that exception. Legacy
                stored records keep their `excepted` outcome with honest legacy labelling and are
                never reclassified.
              </p>
            </>
          ) : (
            <ul className="flex list-none flex-col gap-1.5 p-0">
              {TIER_IDS.map((tier) => {
                const entry = proof.tiers.find((candidate) => candidate.tier === tier)
                const legacyExtractionGap =
                  entry !== undefined &&
                  isLegacyExtractionGapOutcome(entry.outcome, tier, proof.exceptions)
                const inapplicabilityIssue =
                  entry?.outcome === 'genuinely-not-applicable'
                    ? inapplicabilitySupportIssue(entry)
                    : undefined
                const inapplicabilityApprovalIssue =
                  entry?.outcome === 'genuinely-not-applicable' && entry.approver !== undefined
                    ? inapplicabilityApprovalRefusal(entry)
                    : undefined
                const displayedRationale =
                  entry === undefined
                    ? undefined
                    : displayedInapplicabilityRationale(
                        entry.rationale,
                        entry.inapplicability?.basis,
                      )
                return (
                  <li
                    key={tier}
                    className="flex flex-wrap items-center gap-2 rounded-control border border-rule bg-surface px-3 py-2"
                  >
                    <Icon name={tier} />
                    <span className="text-body-sm font-semibold text-text">
                      {TIER_LABELS[tier]}
                    </span>
                    {entry === undefined ? (
                      <span className="text-body-sm text-bad">
                        Blocker: no conformance entry recorded. Next step: the holding agent returns
                        this tier as matched, mismatched, genuinely-not-applicable,
                        extraction-unavailable, missing or excepted.
                      </span>
                    ) : (
                      <>
                        <span className="text-body-sm text-text">Outcome: {entry.outcome}</span>
                        {legacyExtractionGap ? (
                          <span className="text-body-sm text-bad">
                            Legacy outcome: stored excepted for an extraction gap; not reclassified
                            and does not pass as a complete conformance claim or an approved
                            exception.
                          </span>
                        ) : null}
                        {displayedRationale === undefined ? null : (
                          <span className="text-body-sm break-words text-text-2">
                            Rationale: {displayedRationale}
                          </span>
                        )}
                        {entry.inapplicability === undefined ? null : (
                          <span className="text-caption break-words text-muted">
                            Inapplicability support: basis {entry.inapplicability.basis}; evidence{' '}
                            {entry.inapplicability.evidence.join(', ')}
                          </span>
                        )}
                        {entry.outcome === 'genuinely-not-applicable' ? (
                          inapplicabilityIssue !== undefined ? (
                            <span className="text-body-sm text-bad">
                              Inapplicability support invalid or unverifiable:{' '}
                              {inapplicabilityIssue}. This claim does not pass and cannot be
                              approved until the holding agent returns structured support grounded
                              in the mapped slice.
                            </span>
                          ) : entry.approver === undefined ? (
                            <span className="text-body-sm text-bad">
                              Inapplicability support present; owner approval pending. This tier
                              does not pass until the owner approves its structured support below.
                            </span>
                          ) : inapplicabilityApprovalIssue !== undefined ? (
                            <span className="text-body-sm text-bad">
                              Inapplicability approval invalid: {inapplicabilityApprovalIssue}. This
                              tier does not pass until the owner re-ratifies it below.
                            </span>
                          ) : (
                            <>
                              <span className="text-body-sm text-text-2">
                                Inapplicability approved by {entry.approver}; the recorded owner
                                approval stands.
                              </span>
                              <GateRecordLine record={entry.gateRecord} />
                            </>
                          )
                        ) : null}
                        <span className="text-caption break-all text-muted">
                          {entry.sourcePointer}
                        </span>
                        <Icon name="convert" className="text-muted" />
                        <span className="text-caption break-all text-muted">
                          {entry.targetPointer ?? '(no target pointer)'}
                        </span>
                      </>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <section aria-labelledby="proof-exceptions" className="flex flex-col gap-2">
          <h2 id="proof-exceptions" className="text-body font-semibold text-text">
            Exceptions
          </h2>
          {proof === null ? (
            <Blocker
              text="Blocker: no proof record, so no exceptions are recorded."
              next="Next step: an assigned agent returns proof; any deliberate difference appears here with its old behaviour, new behaviour and reason allowed."
            />
          ) : proof.exceptions.length === 0 ? (
            <p className="text-body-sm text-muted">No exceptions are recorded on this proof.</p>
          ) : (
            <ul className="flex list-none flex-col gap-1.5 p-0">
              {proof.exceptions.map((exception) => (
                <li
                  key={exception.targetDifference}
                  className="flex flex-col gap-1 rounded-control border border-rule bg-surface px-3 py-2"
                >
                  <p className="text-body-sm text-text">
                    <span className="font-semibold">Old behaviour:</span>{' '}
                    {exception.sourceBehaviour}
                  </p>
                  <p className="text-body-sm text-text">
                    <span className="font-semibold">New behaviour:</span>{' '}
                    {exception.targetDifference}
                  </p>
                  <p className="text-body-sm text-text-2">
                    <span className="font-semibold">Reason allowed:</span> {exception.reason}
                  </p>
                  <p className="text-caption text-muted">
                    {exception.approver === undefined
                      ? 'Not approved by the owner yet.'
                      : `Approved by ${exception.approver}.`}
                  </p>
                  {isLegacyExtractionGapException(exception) ? (
                    <p className="text-body-sm text-bad">
                      Legacy extraction-gap record: stored under the old `excepted` outcome, kept
                      readable and not reclassified. It does not pass as a match or an approved
                      exception and blocks complete conformance and Done.
                    </p>
                  ) : null}
                  <GateRecordLine record={exception.gateRecord} />
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-labelledby="proof-leanness" className="flex flex-col gap-2">
          <h2 id="proof-leanness" className="text-body font-semibold text-text">
            Leanness
          </h2>
          {proof === null ? (
            <Blocker
              text="Blocker: no proof record, so leanness is not recorded."
              next="Next step: an assigned agent returns proof with single-use helpers and production and test sizes."
            />
          ) : proof.leanness === undefined ? (
            <Blocker
              text="Blocker: leanness is not recorded on the returned proof."
              next="Next step: the holding agent returns leanness figures, then this record is re-read."
            />
          ) : (
            <div className="flex flex-col gap-1 rounded-control border border-rule bg-surface px-3 py-2">
              <p className="text-body-sm text-text">
                Single-use helpers:{' '}
                {proof.leanness.singleUseHelpers.length === 0
                  ? 'none recorded (no leanness breach)'
                  : proof.leanness.singleUseHelpers.join(', ')}
              </p>
              <p className="text-body-sm text-text-2">
                Production {proof.leanness.productionLoc} lines, test {proof.leanness.testLoc}{' '}
                lines.
              </p>
              <p className="text-body-sm text-text-2">
                {proof.leanness.singleUseHelpers.length === 0
                  ? 'No leanness breach needs approval.'
                  : proof.leanness.breachApprover === undefined
                    ? 'Leanness breach not approved by the owner yet.'
                    : `Leanness breach approved by ${proof.leanness.breachApprover}.`}
              </p>
              {proof.leanness.normalized === undefined ? (
                <p className="text-caption text-muted">
                  Normalized measures not recorded for this historical proof; the figures above
                  stand as recorded.
                </p>
              ) : (
                <NormalizedLeannessDetails normalized={proof.leanness.normalized} />
              )}
              <GateRecordLine record={proof.leanness.gateRecord} />
            </div>
          )}
        </section>

        <section aria-labelledby="proof-state" className="flex flex-col gap-2">
          <h2 id="proof-state" className="text-body font-semibold text-text">
            Queue state, criteria state and status vocabularies
          </h2>
          <div className="flex flex-col gap-1 rounded-control border border-rule bg-surface px-3 py-2">
            <p className="text-body-sm text-text">
              <span className="font-semibold">Queue state:</span> {view.queue.state}
              {view.queue.position === null
                ? ''
                : `, position ${view.queue.position + 1} in the queue`}
              {view.queue.assignment === null
                ? ''
                : `, assigned to ${view.queue.assignment.agentId} at ${view.queue.assignment.assignedAt}`}
              . Ready: {view.queue.ready ? 'yes' : 'no'}.
            </p>
            {view.queue.blockers.length === 0 ? null : (
              <ul className="flex list-none flex-col gap-1 p-0">
                {view.queue.blockers.map((blocker) => (
                  <li key={blocker.message} className="text-body-sm text-bad">
                    {blocker.kind}: {blocker.message}
                  </li>
                ))}
              </ul>
            )}
            <p className="text-body-sm text-text">
              <span className="font-semibold">Criteria:</span>{' '}
              {criteria === null
                ? 'no criteria recorded yet (a first draft saves against expected revision 0)'
                : `revision ${criteria.revision}`}
              {criteria?.approval === undefined
                ? ''
                : `, approved by ${criteria.approval.by} at ${criteria.approval.at} for revision ${criteria.approval.revision}`}
              . Criteria gate: {view.gate.passes ? 'passes' : 'does not pass yet'}.
            </p>
            {view.gate.blockers.length === 0 ? null : (
              <ul className="flex list-none flex-col gap-1 p-0">
                {view.gate.blockers.map((blocker) => (
                  <li key={blocker} className="text-body-sm text-bad">
                    Criteria gate blocker: {blocker}
                  </li>
                ))}
              </ul>
            )}
            <p className="text-body-sm text-text">
              <span className="font-semibold">{view.board.label}:</span>{' '}
              {view.board.columnLabel ?? 'no board column (this item carries none)'}.{' '}
              {view.board.reason}
            </p>
            {view.board.blockers.length === 0 ? null : (
              <ul className="flex list-none flex-col gap-1 p-0">
                {view.board.blockers.map((blocker) => (
                  <li key={blocker} className="text-body-sm text-bad">
                    Board blocker: {blocker}
                  </li>
                ))}
              </ul>
            )}
            <p className="text-body-sm text-text">
              <span className="font-semibold">{view.lifecycle.label}:</span>{' '}
              {LIFECYCLE_LABELS[view.lifecycle.status]}. {view.lifecycle.reason}
            </p>
          </div>
        </section>

        <section aria-labelledby="proof-absorption" className="flex flex-col gap-2">
          <h2 id="proof-absorption" className="text-body font-semibold text-text">
            Absorption provenance
          </h2>
          {view.absorption === null || view.absorption === undefined ? (
            <p className="text-body-sm text-muted">
              No absorbedBy relationship is recorded for this item. Record one with{' '}
              <span className="font-mono">atlas item absorb</span> or the absorb route when this
              item's criteria are covered by another item; partial coverage stays unresolved until
              every criterion has explicit traceable evidence.
            </p>
          ) : (
            <div
              className="flex flex-col gap-2 rounded-control border border-rule bg-surface px-3 py-2"
              data-absorption-provenance={itemId}
            >
              <p className="text-body-sm text-text">
                <span className="font-semibold">Absorbed by:</span>{' '}
                <span className="font-mono">{view.absorption.absorbingItemId}</span>. Coverage:{' '}
                {view.absorption.coveredCount} covered, {view.absorption.unresolvedCount} unresolved
                ({view.absorption.complete ? 'complete' : 'incomplete'}).
              </p>
              <p className="text-body-sm text-text-2">
                Target revision {view.absorption.targetRevision?.branch ?? ''}@
                {view.absorption.targetRevision?.headCommit ?? ''}, tree{' '}
                <span className="font-mono">{view.absorption.targetRevision?.treeHash ?? ''}</span>,
                proof digest <span className="font-mono">{view.absorption.proofDigest ?? ''}</span>.
                Criteria revisions: absorbed {view.absorption.absorbedCriteriaRevision ?? '-'},
                absorbing {view.absorption.absorbingCriteriaRevision ?? '-'}.
              </p>
              <p className="text-caption text-muted">
                Recorded by {view.absorption.recordedBy ?? '-'} at{' '}
                {view.absorption.recordedAt ?? '-'} for owner decision{' '}
                {view.absorption.decisionRef ?? '-'}.
              </p>
              <GateRecordLine record={view.absorption.gateRecord} />
              <div className="flex flex-col gap-1">
                {view.absorption.criteria.map((criterion) => (
                  <div
                    key={criterion.criterionId}
                    className="flex flex-col gap-0.5 rounded-control border border-rule bg-surface-2 px-2 py-1.5"
                    data-absorption-criterion={criterion.criterionId}
                    data-absorption-status={criterion.status}
                  >
                    <p className="text-body-sm text-text">
                      <span className="font-mono">{criterion.criterionId}</span>:{' '}
                      {criterion.status === 'covered' ? 'Explicitly covered' : 'Unresolved'}
                    </p>
                    {criterion.coveredBy.length === 0 ? null : (
                      <p className="text-caption break-words text-text-2">
                        Covered via absorbing criteria{' '}
                        {criterion.coveredBy
                          .map(
                            (cover) =>
                              `${cover.criterionId} (checks: ${cover.checkNames.join(', ')}; evidence: ${cover.evidence.join(', ')})`,
                          )
                          .join('; ')}
                        .
                      </p>
                    )}
                    {criterion.blockers.map((blocker) => (
                      <p
                        key={blocker}
                        className="text-body-sm break-words text-bad"
                        data-absorption-blocker={criterion.criterionId}
                      >
                        {blocker}
                      </p>
                    ))}
                  </div>
                ))}
              </div>
              {view.absorption.blockers.length === 0 ? null : (
                <ul className="flex list-none flex-col gap-1 p-0">
                  {view.absorption.blockers.map((blocker) => (
                    <li
                      key={blocker}
                      className="text-body-sm break-words text-bad"
                      data-absorption-blocker="global"
                    >
                      Absorption blocker: {blocker}
                    </li>
                  ))}
                </ul>
              )}
              {view.absorption.disposed ? (
                <div className="flex flex-col gap-0.5">
                  <p className="text-body-sm text-text">
                    Disposed by owner decision {view.absorption.disposition?.decisionRef ?? '-'} by{' '}
                    {view.absorption.disposition?.by ?? '-'} at{' '}
                    {view.absorption.disposition?.at ?? '-'}. All criteria were explicitly covered
                    and valid when disposed.
                  </p>
                  <GateRecordLine record={view.absorption.disposition?.gateRecord} />
                </div>
              ) : view.absorption.complete ? (
                <div className="flex flex-col gap-1.5 rounded-control border border-rule bg-surface-2 px-2 py-2">
                  <h3 className="text-body-sm font-semibold text-text">
                    Dispose absorbed item (owner decision)
                  </h3>
                  <p className="text-caption text-muted">
                    Every criterion is explicitly covered against the current absorbing proof and
                    target revision. Disposal needs the owner decision reference and stays a human
                    gate; it marks the item skipped under absorption and never counts it done twice.
                  </p>
                  <TextInput
                    label="Owner decision reference"
                    value={absorptionDecision}
                    onChange={(value) => setAbsorptionDecision(value)}
                    placeholder="shared:Decision/adr-..."
                  />
                  <div>
                    <Button
                      onClick={() => void disposeAbsorbedItem()}
                      pending={pendingKey === 'dispose-absorbed'}
                      aria-label={`Dispose absorbed item ${itemId}`}
                    >
                      <Icon name="check" />
                      Dispose absorbed item
                    </Button>
                  </div>
                </div>
              ) : null}
              {absorptionNotice === null ? null : (
                <p role="status" className="text-body-sm text-text-2">
                  {absorptionNotice}
                </p>
              )}
              {absorptionRefusal === null ? null : (
                <RefusalPanel
                  refusal={absorptionRefusal}
                  title="The absorption disposal was refused"
                />
              )}
            </div>
          )}
        </section>

        <section aria-labelledby="proof-criteria" className="flex flex-col gap-3">
          <h2 id="proof-criteria" className="text-body font-semibold text-text">
            Criteria editor
          </h2>
          <p className="max-w-[72ch] text-body-sm text-muted">
            This section is the only place criteria are drafted, converted, waived and approved.
            Advisor notes from a proposal accepted in Review attach here automatically when criteria
            already exist, and manual notes attach through the form below. Tab moves through the
            fields in reading order (id, tier, current behaviour, expected behaviour, evidence, then
            the next entry); typing in a field never triggers list keys.
          </p>
          {criteria === null ? (
            <Blocker
              text="Blocker: no criteria are recorded for this item yet."
              next="Next step: write the first draft below (it saves against expected revision 0), then approve it."
            />
          ) : null}

          {criteriaRefusal === null ? null : (
            <RefusalPanel
              refusal={criteriaRefusal}
              title="The criteria action was refused"
              extra={
                staleCurrent === null ? null : (
                  <div className="flex flex-col gap-2">
                    <p className="text-body-sm text-text">
                      Your preserved draft is still in the editor below. The current criteria are
                      revision {staleCurrent.revision}:
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <div className="flex min-w-56 flex-1 flex-col gap-1 rounded-control border border-rule bg-surface-2 px-3 py-2">
                        <h3 className="text-body-sm font-semibold text-text">
                          Your preserved draft
                        </h3>
                        {entriesDraft.length === 0 ? (
                          <p className="text-body-sm text-muted">(no entries in your draft)</p>
                        ) : (
                          entriesDraft.map((draft, index) => (
                            <p
                              key={draft.uid ?? `draft-${index}`}
                              className="text-body-sm text-text-2"
                            >
                              {draft.id || '(no id yet)'}:{' '}
                              {draft.expectedBehaviour || draft.currentBehaviour}
                            </p>
                          ))
                        )}
                      </div>
                      <div className="flex min-w-56 flex-1 flex-col gap-1 rounded-control border border-rule bg-surface-2 px-3 py-2">
                        <h3 className="text-body-sm font-semibold text-text">
                          Current criteria, revision {staleCurrent.revision}
                        </h3>
                        {staleCurrent.entries.length === 0 ? (
                          <p className="text-body-sm text-muted">(no entries recorded)</p>
                        ) : (
                          staleCurrent.entries.map((entry) => (
                            <p key={entry.id} className="text-body-sm text-text-2">
                              {entry.id}: {entry.expectedBehaviour}
                            </p>
                          ))
                        )}
                      </div>
                    </div>
                    <p className="text-body-sm text-text">
                      Re-reading is required before saving: load the current revision into the
                      editor, re-apply your changes against it, then save.
                    </p>
                    <div>
                      <Button onClick={loadCurrentIntoEditor}>
                        <Icon name="refresh" />
                        Load current criteria into editor
                      </Button>
                    </div>
                  </div>
                )
              }
            />
          )}

          <div className="flex flex-col gap-3">
            {entriesDraft.map((draft, index) => (
              <fieldset
                key={draft.uid ?? `entry-${index}`}
                className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
              >
                <legend className="px-1 text-body-sm font-semibold text-text">
                  Criterion {index + 1}
                </legend>
                <div className="flex flex-wrap items-start gap-2">
                  <TextInput
                    label={`Criterion ${index + 1} id`}
                    value={draft.id}
                    onChange={(value) => updateEntry(index, { id: value })}
                    {...(fieldErrors[`entry-${index}-id`] === undefined
                      ? {}
                      : { error: fieldErrors[`entry-${index}-id`] })}
                  />
                  <Select
                    label={`Criterion ${index + 1} tier`}
                    value={draft.tier}
                    options={TIER_OPTIONS}
                    onChange={(value) => updateEntry(index, { tier: value as ProofTier })}
                  />
                  <Button
                    aria-label={`Remove criterion ${index + 1}`}
                    onClick={() =>
                      setEntriesDraft((current) =>
                        current.filter((_, draftIndex) => draftIndex !== index),
                      )
                    }
                  >
                    Remove criterion
                  </Button>
                </div>
                <Textarea
                  label={`Criterion ${index + 1} current behaviour`}
                  value={draft.currentBehaviour}
                  onChange={(value) => updateEntry(index, { currentBehaviour: value })}
                  {...(fieldErrors[`entry-${index}-currentBehaviour`] === undefined
                    ? {}
                    : { error: fieldErrors[`entry-${index}-currentBehaviour`] })}
                />
                <Textarea
                  label={`Criterion ${index + 1} expected behaviour`}
                  value={draft.expectedBehaviour}
                  onChange={(value) => updateEntry(index, { expectedBehaviour: value })}
                  {...(fieldErrors[`entry-${index}-expectedBehaviour`] === undefined
                    ? {}
                    : { error: fieldErrors[`entry-${index}-expectedBehaviour`] })}
                />
                <Textarea
                  label={`Criterion ${index + 1} evidence, one pointer per line`}
                  value={draft.evidenceText}
                  onChange={(value) => updateEntry(index, { evidenceText: value })}
                  rows={2}
                />
              </fieldset>
            ))}

            {validationCount === 0 ? null : (
              <p role="alert" className="text-body-sm text-bad">
                {validationCount} {validationCount === 1 ? 'field needs' : 'fields need'} attention
                before the draft can save. Your typed text is preserved.
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                pending={pendingKey === 'save-draft'}
                onClick={() => void saveDraft()}
              >
                Save criteria draft
              </Button>
              <Button onClick={() => setEntriesDraft((current) => [...current, blankDraft()])}>
                Add a criterion
              </Button>
              {draftDirty ? (
                <span className="text-body-sm text-muted">
                  Unsaved changes against revision {loadedRevision}.
                </span>
              ) : (
                <span className="text-body-sm text-muted">
                  Editor holds revision {loadedRevision} unchanged.
                </span>
              )}
            </div>
            <p className="text-caption text-muted">
              Saving a draft moves to the next revision and clears any approval. Untouched entries
              save as read; a refused save keeps every typed word.
            </p>
          </div>

          <div className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3">
            <h3 className="text-body-sm font-semibold text-text">Approve criteria</h3>
            {criteria === null ? (
              <p className="text-body-sm text-muted">
                No criteria to approve yet: save the first draft above, then approve its revision.
              </p>
            ) : criteria.approval?.revision === criteria.revision ? (
              <p className="text-body-sm text-text">
                <Icon name="badge" /> Approved by {criteria.approval.by} at {criteria.approval.at}{' '}
                for revision {criteria.approval.revision}.
                <GateRecordLine record={criteria.approval.gateRecord} />
              </p>
            ) : (
              <>
                <p className="text-body-sm text-text-2">
                  Evidence: the criteria gate currently{' '}
                  {view.gate.passes ? 'passes' : 'does not pass'} at revision {criteria.revision}
                  {view.gate.blockers.length === 0
                    ? '.'
                    : `, blocked by: ${view.gate.blockers.join('; ')}.`}
                </p>
                <div>
                  <Button
                    variant="primary"
                    pending={pendingKey === 'approve-criteria'}
                    aria-label={`Approve criteria revision ${criteria.revision}`}
                    onClick={approveCriteriaAction}
                  >
                    <Icon name="badge" />
                    Approve criteria revision {criteria.revision}
                  </Button>
                </div>
              </>
            )}
          </div>

          <div className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3">
            <h3 className="text-body-sm font-semibold text-text">Advisor notes</h3>
            {(criteria?.advisorNotes ?? []).length === 0 ? (
              <p className="text-body-sm text-muted">
                No advisor notes are attached to these criteria.
              </p>
            ) : (
              <ul className="flex list-none flex-col gap-3 p-0">
                {(criteria?.advisorNotes ?? []).map((note) => (
                  <NoteControls
                    key={note.id}
                    note={note}
                    entries={criteria?.entries ?? []}
                    pendingKey={pendingKey}
                    waiveReason={waiveReasons[note.id] ?? ''}
                    convertChoice={convertChoices[note.id] ?? criteria?.entries[0]?.id ?? ''}
                    convertDraft={convertDraftOf(note.id)}
                    onWaiveReason={(value) =>
                      setWaiveReasons((current) => ({ ...current, [note.id]: value }))
                    }
                    onConvertChoice={(value) =>
                      setConvertChoices((current) => ({ ...current, [note.id]: value }))
                    }
                    onConvertDraft={(draft) =>
                      setConvertDrafts((current) => ({ ...current, [note.id]: draft }))
                    }
                    onWaive={() => waiveNote(note)}
                    onConvert={() => convertNote(note)}
                  />
                ))}
              </ul>
            )}

            <div className="flex flex-col gap-2 border-t border-rule pt-3">
              <h4 className="text-body-sm font-semibold text-text">
                Attach a note Review did not carry (manual fallback)
              </h4>
              <p className="max-w-[72ch] text-body-sm text-muted">
                The normal path needs no form: run the advisor for this item, accept its proposal in
                Review, and its notes attach to these criteria automatically. Use this form only for
                a note you are typing yourself (for example one an advisor gave you outside Review),
                and give it a short id of your own, such as the note name the advisor used.
              </p>
              {attachRefusal === null ? null : (
                <RefusalPanel refusal={attachRefusal} title="The advisor note was not attached" />
              )}
              <div className="flex flex-wrap items-start gap-2">
                <TextInput
                  label="Advisor note id (your own short name)"
                  value={attachId}
                  onChange={setAttachId}
                />
              </div>
              <Textarea label="Advisor note text" value={attachText} onChange={setAttachText} />
              <Textarea
                label="Advisor note evidence, one pointer per line"
                value={attachEvidence}
                onChange={setAttachEvidence}
                rows={2}
              />
              <div>
                <Button
                  pending={pendingKey === 'attach-note'}
                  aria-label="Attach advisor note"
                  onClick={attachNote}
                >
                  Attach advisor note
                </Button>
              </div>
            </div>
          </div>
        </section>

        <section aria-labelledby="proof-gates" className="flex flex-col gap-3">
          <h2 id="proof-gates" className="text-body font-semibold text-text">
            Gate actions
          </h2>
          <p className="max-w-[72ch] text-body-sm text-muted">
            Evidence first: each gate restates its evidence before its control. Every gate action
            carries the digest read above; a stale digest is refused before anything is written.
          </p>

          {gateRefusal === null ? null : (
            <div className="flex flex-col gap-1 rounded-card border border-bad bg-surface px-3 py-3">
              <h3 className="flex items-center gap-2 text-body-sm font-semibold text-text">
                <Icon name="lock" className="text-bad" />
                Gate action refused
              </h3>
              <p role="alert" className="text-body-sm break-words text-text">
                {gateRefusal.message}
              </p>
              <p className="text-body-sm text-text-2">
                <span className="font-semibold">Blocked:</span>{' '}
                {gateRefusal.why ?? gateRefusal.message}
              </p>
              <p className="text-body-sm text-text-2">
                <span className="font-semibold">Gate:</span> {gateRefusal.gateLabel}
              </p>
              <p className="text-body-sm text-text-2">
                <span className="font-semibold">Current criteria revision:</span>{' '}
                {gateRefusal.criteriaRecorded
                  ? gateRefusal.criteriaRevision
                  : 'none recorded yet (expected revision 0)'}
              </p>
              <p className="text-body-sm text-text-2">
                <span className="font-semibold">Next step:</span>{' '}
                {gateRefusal.fix ?? 'Re-read the proof, then retry the gate action.'}
              </p>
              {gateRefusal.preserved === undefined ? null : (
                <p className="text-body-sm text-muted">Preserved: {gateRefusal.preserved}</p>
              )}
              <p className="font-mono text-body-sm text-text">{gateRefusal.code}</p>
              {gateRefusal.code === 'ATLAS_BOARD_STALE_PROOF_DIGEST' ? (
                <p className="text-body-sm text-text">
                  Stale proof: the proof changed since you read it. Re-read before any gate action.
                </p>
              ) : null}
              <div>
                <Button onClick={() => void load('reread')} pending={retrying}>
                  <Icon name="refresh" />
                  Re-read proof
                </Button>
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3">
            <h3 className="flex items-center gap-2 text-body-sm font-semibold text-text">
              <Icon name="shield" />
              Approve exceptions
            </h3>
            {proof === null ? (
              <p className="text-body-sm text-muted">
                <Icon name="lock" /> Exception gate is closed: no proof record is recorded, so there
                is no exception to approve. Next step: an assigned agent returns proof.
              </p>
            ) : proof.exceptions.length === 0 ? (
              <p className="text-body-sm text-muted">
                <Icon name="lock" /> Exception gate is closed: this proof records no exceptions.
                Nothing needs approving here.
              </p>
            ) : (
              <ul className="flex list-none flex-col gap-2 p-0">
                {proof.exceptions.map((exception) => (
                  <li key={exception.targetDifference} className="flex flex-col gap-1">
                    <p className="text-body-sm text-text">
                      Evidence for &ldquo;{exception.targetDifference}&rdquo;: old behaviour{' '}
                      {exception.sourceBehaviour}, new behaviour {exception.targetDifference},
                      reason allowed: {exception.reason}.
                    </p>
                    {exception.approver === undefined ? (
                      <div>
                        <Button
                          pending={pendingKey === `exception:${exception.targetDifference}`}
                          aria-label={`Approve exception ${exception.targetDifference}`}
                          onClick={() =>
                            void runGate(
                              `exception:${exception.targetDifference}`,
                              () =>
                                api.approveException(itemId, {
                                  by: actingBy,
                                  targetDifference: exception.targetDifference,
                                  expectedProofDigest: digest ?? '',
                                }),
                              `Exception "${exception.targetDifference}" approved by ${actingText}.`,
                            )
                          }
                        >
                          <Icon name="shield" />
                          Approve exception {exception.targetDifference}
                        </Button>
                      </div>
                    ) : (
                      <>
                        <p className="text-body-sm text-text-2">
                          <Icon name="check" /> Approved by {exception.approver}. The recorded
                          approval stands.
                        </p>
                        <GateRecordLine record={exception.gateRecord} />
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3">
            <h3 className="flex items-center gap-2 text-body-sm font-semibold text-text">
              <Icon name="shield" />
              Approve genuine inapplicability
            </h3>
            {proof === null ? (
              <p className="text-body-sm text-muted">
                <Icon name="lock" /> Inapplicability gate is closed: no proof record is recorded, so
                there is no genuine-inapplicability tier to approve. Next step: an assigned agent
                returns proof.
              </p>
            ) : inapplicableTiers.length === 0 ? (
              <p className="text-body-sm text-muted">
                <Icon name="lock" /> Inapplicability gate is closed: this proof records no
                genuinely-not-applicable tiers. Nothing needs approving here.
              </p>
            ) : (
              <ul className="flex list-none flex-col gap-2 p-0">
                {inapplicableTiers.map((entry) => {
                  const issue = inapplicabilitySupportIssue(entry)
                  const approvalIssue =
                    entry.approver === undefined ? undefined : inapplicabilityApprovalRefusal(entry)
                  const label = TIER_LABELS[entry.tier]
                  return (
                    <li key={entry.tier} className="flex flex-col gap-1">
                      <p className="text-body-sm break-words text-text">
                        Evidence for {label}: rationale{' '}
                        {displayedInapplicabilityRationale(
                          entry.rationale,
                          entry.inapplicability?.basis,
                        ) ?? '(none)'}
                        , basis {entry.inapplicability?.basis ?? '(none)'}, evidence{' '}
                        {entry.inapplicability?.evidence.join(', ') ?? '(none)'}.
                      </p>
                      {issue !== undefined ? (
                        <p className="text-body-sm text-bad">
                          <Icon name="lock" /> Cannot approve: {issue}. Next step: the holding agent
                          returns valid structured support grounded in the mapped slice.
                        </p>
                      ) : entry.approver !== undefined && approvalIssue === undefined ? (
                        <>
                          <p className="text-body-sm text-text-2">
                            <Icon name="check" /> Approved by {entry.approver}. The recorded
                            approval stands.
                          </p>
                          <GateRecordLine record={entry.gateRecord} />
                        </>
                      ) : (
                        <div>
                          {approvalIssue === undefined ? null : (
                            <p className="text-body-sm text-bad">
                              <Icon name="lock" /> Existing approval invalid: {approvalIssue}. The
                              owner must approve again.
                            </p>
                          )}
                          <Button
                            pending={pendingKey === `inapplicability:${entry.tier}`}
                            aria-label={`Approve inapplicability ${label}`}
                            onClick={() =>
                              void runGate(
                                `inapplicability:${entry.tier}`,
                                () =>
                                  api.approveInapplicability(itemId, {
                                    by: actingBy,
                                    tier: entry.tier,
                                    expectedProofDigest: digest ?? '',
                                  }),
                                `${label} inapplicability approved by ${actingText}.`,
                              )
                            }
                          >
                            <Icon name="shield" />
                            Approve inapplicability {label}
                          </Button>
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          <div className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3">
            <h3 className="flex items-center gap-2 text-body-sm font-semibold text-text">
              <Icon name="shield" />
              Approve leanness breach
            </h3>
            {proof?.leanness === undefined ? (
              <p className="text-body-sm text-muted">
                <Icon name="lock" /> Leanness gate is closed:{' '}
                {proof === null
                  ? 'no proof record is recorded'
                  : 'leanness is not recorded on this proof'}
                . Next step: the holding agent returns leanness figures.
              </p>
            ) : proof.leanness.singleUseHelpers.length === 0 ? (
              <p className="text-body-sm text-muted">
                <Icon name="lock" /> Leanness gate is closed: no single-use helpers are recorded, so
                there is no breach to approve. Production {proof.leanness.productionLoc} lines, test{' '}
                {proof.leanness.testLoc} lines.
              </p>
            ) : proof.leanness.breachApprover !== undefined ? (
              <>
                <p className="text-body-sm text-text-2">
                  <Icon name="check" /> Leanness breach approved by {proof.leanness.breachApprover}{' '}
                  for helpers {proof.leanness.singleUseHelpers.join(', ')}.
                </p>
                <GateRecordLine record={proof.leanness.gateRecord} />
              </>
            ) : (
              <>
                <p className="text-body-sm text-text">
                  Evidence: single-use helpers {proof.leanness.singleUseHelpers.join(', ')},
                  production {proof.leanness.productionLoc} lines, test {proof.leanness.testLoc}{' '}
                  lines. The breach is not approved yet.
                </p>
                <div>
                  <Button
                    pending={pendingKey === 'leanness'}
                    aria-label="Approve leanness breach"
                    onClick={() =>
                      void runGate(
                        'leanness',
                        () =>
                          api.approveLeanness(itemId, {
                            by: actingBy,
                            expectedProofDigest: digest ?? '',
                          }),
                        `Leanness breach approved by ${actingText}.`,
                      )
                    }
                  >
                    <Icon name="shield" />
                    Approve leanness breach
                  </Button>
                </div>
              </>
            )}
          </div>

          <div className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3">
            <h3 className="flex items-center gap-2 text-body-sm font-semibold text-text">
              <Icon name="badge" />
              Confirm done
            </h3>
            {proof === null ? (
              <p className="text-body-sm text-muted">
                <Icon name="lock" /> Owner confirmation gate is closed: no proof record is recorded.
                Next step: an assigned agent returns proof, then the gates above are approved, then
                done is confirmed here.
              </p>
            ) : proof.ownerConfirmation !== undefined ? (
              <>
                <p className="text-body-sm text-text">
                  <Icon name="badge" /> Confirmed done by {proof.ownerConfirmation.by} at{' '}
                  {proof.ownerConfirmation.at}, at criteria revision {revisionNow}. The recorded
                  confirmation stands.
                </p>
                <GateRecordLine record={proof.ownerConfirmation.gateRecord} />
              </>
            ) : (
              <>
                <p className="text-body-sm text-text">
                  Evidence:{' '}
                  {proof.behaviourChecks.filter((check) => check.result === 'passed').length} of{' '}
                  {proof.behaviourChecks.length} behaviour checks passed;{' '}
                  {unapprovedExceptions.length} unapproved{' '}
                  {unapprovedExceptions.length === 1 ? 'exception' : 'exceptions'}; leanness{' '}
                  {leannessOpen ? 'breach unapproved' : 'recorded'}; criteria gate{' '}
                  {view.gate.passes ? 'passes' : 'does not pass'} at revision {revisionNow}.
                </p>
                {confirmBlockers.length === 0 ? (
                  <p className="text-body-sm text-text-2">
                    <Icon name="check" /> Owner confirmation gate is open: no blocker remains.
                  </p>
                ) : (
                  <ul className="flex list-none flex-col gap-1 p-0">
                    {confirmBlockers.map((blocker) => (
                      <li key={`${blocker.kind}:${blocker.text}`} className="text-body-sm text-bad">
                        <Icon name="lock" /> {blocker.text} ({blocker.kind}). Next step:{' '}
                        {nextStepFor(blocker.text, blocker.kind)}.
                      </li>
                    ))}
                  </ul>
                )}
                <div>
                  <Button
                    variant="primary"
                    pending={pendingKey === 'confirm-done'}
                    aria-label="Confirm done"
                    onClick={() =>
                      void runGate(
                        'confirm-done',
                        () =>
                          api.confirmDone(itemId, {
                            by: actingBy,
                            expectedProofDigest: digest ?? '',
                          }),
                        `Done confirmed by ${actingText} at criteria revision ${revisionNow}.`,
                      )
                    }
                  >
                    <Icon name="badge" />
                    Confirm done
                  </Button>
                </div>
              </>
            )}
          </div>
        </section>

        <p className="text-caption text-muted">
          One item, no search: missing proof or criteria parts are named as blockers in their
          sections above, not shown as an empty result.
        </p>
      </div>
    </div>
  )
}

function IndependentAcceptanceDetails({
  proofPresent,
  acceptanceRequired,
  acceptance,
  itemId,
}: {
  proofPresent: boolean
  acceptanceRequired: boolean
  acceptance: IndependentAcceptanceView | null
  itemId: string
}) {
  if (!proofPresent) {
    return (
      <p className="text-body-sm text-muted">
        No proof record is recorded, so no independent acceptance evidence exists to read.
      </p>
    )
  }
  if (acceptance === null) {
    if (acceptanceRequired) {
      return (
        <Blocker
          text="Blocker: independent acceptance evidence is missing. Implementation behaviour checks are not independent acceptance."
          next={`Next step: have the verifier freeze the specification and author the acceptance suite, then run atlas run verify --item ${itemId} as a verifier identity.`}
        />
      )
    }
    return (
      <p className="text-body-sm text-muted">
        No independent acceptance evidence is recorded on this historical proof; implementation
        behaviour checks above are not independent acceptance.
      </p>
    )
  }
  const passed = acceptance.results.outcome === 'passed'
  const failedCases = acceptance.results.cases.filter((entry) => entry.outcome !== 'passed')
  return (
    <div className="flex flex-col gap-1.5 rounded-control border border-rule bg-surface px-3 py-2">
      <p className="flex flex-wrap items-center gap-2 text-body-sm text-text">
        <Icon name={passed ? 'pass' : 'fail'} className={passed ? 'text-text' : 'text-bad'} />
        <span className="font-semibold">{passed ? 'Passed' : 'Failed'}</span>
        <span>
          verifier {acceptance.verifier.identityId} ({acceptance.verifier.identityKind})
        </span>
        <span className="text-caption text-muted">
          independent acceptance, not implementation tests
        </span>
      </p>
      {acceptance.validationOnly === true ? (
        <p className="text-body-sm text-bad" data-validation-only="true">
          Validation-only simulation acceptance: this evidence never qualifies production Done,
          acceptance or qualification; rerun verification in a production-classified workspace for
          production evidence.
        </p>
      ) : null}
      <p className="text-body-sm text-text-2">
        Suite {acceptance.suite.suiteId} v{acceptance.suite.version} (manifest{' '}
        <span className="font-mono">{acceptance.suite.manifestDigest}</span>,{' '}
        {acceptance.suite.manifest.files.length} file hash(es)); criteria revision{' '}
        {acceptance.criteriaRevision}; specification v{acceptance.specification.revision} (digest{' '}
        <span className="font-mono">{acceptance.specification.specDigest}</span>).
      </p>
      <p className="text-caption break-all text-muted">
        Target {acceptance.target.portingRunId} {acceptance.target.branch} head{' '}
        {acceptance.target.headCommit} tree {acceptance.target.treeHash}; validation config{' '}
        {acceptance.validationConfig.digest}; source evidence {acceptance.sourceEvidence.length}{' '}
        pinned file(s), digest {acceptance.sourceEvidenceDigest}.
      </p>
      <p className="text-body-sm text-text-2">
        Reference provenance: {acceptance.sourceEquivalence}.{' '}
        {acceptance.sourceEquivalence === 'inferred-from-specification'
          ? 'Reference outputs were inferred from the approved specification; this evidence does not claim independently observed source equivalence.'
          : acceptance.sourceEquivalence === 'observed-from-source'
            ? 'Reference outputs were recorded from pinned source observations (the source was never executed or written).'
            : 'No reference outputs were claimed.'}
      </p>
      {failedCases.length === 0 ? null : (
        <p className="text-body-sm text-bad">
          Blockers: {acceptance.results.failureReasons.join('; ') || 'one or more cases failed'}.
        </p>
      )}
      <ul className="flex list-none flex-col gap-1 p-0">
        {acceptance.results.cases.map((entry) => (
          <li
            key={entry.caseId}
            className="flex flex-col gap-0.5 rounded-control border border-rule bg-surface-2 px-2 py-1"
          >
            <span className="text-body-sm text-text">
              <Icon
                name={entry.outcome === 'passed' ? 'pass' : 'fail'}
                className={entry.outcome === 'passed' ? 'text-text' : 'text-bad'}
              />{' '}
              {entry.caseId} ({entry.kind}): {entry.outcome}, exit {entry.exitCode}, criteria{' '}
              {entry.criterionRefs.map((ref) => `${ref.itemId}:${ref.criterionId}`).join(', ')}
            </span>
            {entry.reference === undefined ? null : (
              <span className="text-caption text-muted">
                Reference {entry.reference.provenance}:{' '}
                {entry.outputMatchedReference === true ? 'matched' : 'did not match'}
                {entry.reference.sourceEvidence === undefined
                  ? ''
                  : ` (source evidence ${entry.reference.sourceEvidence})`}
              </span>
            )}
            {entry.failReasons.length === 0 ? null : (
              <span className="text-caption text-bad">{entry.failReasons.join('; ')}</span>
            )}
            <span className="text-caption break-all text-muted">Log: {entry.logPath}</span>
          </li>
        ))}
      </ul>
      <div className="flex flex-col gap-0.5">
        <p className="text-body-sm font-semibold text-text">Criterion coverage</p>
        <ul className="flex list-none flex-col gap-0.5 p-0">
          {acceptance.criterionCoverage.map((entry) => (
            <li
              key={`${entry.itemId}:${entry.criterionId}`}
              className={entry.covered ? 'text-caption text-text-2' : 'text-caption text-bad'}
            >
              {entry.covered ? 'Covered' : 'Uncovered'}: {entry.itemId}:{entry.criterionId} at
              criteria revision {entry.criteriaRevision} by{' '}
              {entry.caseIds.join(', ') || '(no case)'}
            </li>
          ))}
        </ul>
      </div>
      <p className="text-caption break-all text-muted">
        Evidence id {acceptance.evidenceId}; recorded {acceptance.provenance.recordedAt}.
      </p>
    </div>
  )
}

function NormalizedLeannessDetails({ normalized }: { normalized: LeannessNormalized }) {
  const tree = normalized.finalTree
  const churn = normalized.diffChurn
  const surface = normalized.compatibilitySurface
  const helpers = normalized.helpers
  const entries = [
    ...surface.requiredPublicApi.map((entry) => ({ ...entry, listed: 'required' })),
    ...surface.unnecessary.map((entry) => ({ ...entry, listed: 'unnecessary' })),
  ]
  const duplicateNameList = (items: Array<{ name: string; paths: string[] }>): string =>
    items.length === 0
      ? 'none'
      : items.map((item) => `${item.name} (${item.paths.join(', ')})`).join('; ')
  const finalTreeText =
    `Normalized final tree: authored implementation ${tree.authoredImplementation.files} file(s), ${tree.authoredImplementation.lines} line(s); ` +
    `generated artifacts ${tree.generatedArtifacts.files} file(s), ${tree.generatedArtifacts.lines} line(s) reported separately and excluded from authored code; ` +
    `tests ${tree.tests.files}/${tree.tests.lines}; documentation ${tree.documentation.files}/${tree.documentation.lines}; ` +
    `configuration ${tree.configuration.files}/${tree.configuration.lines}; duplicate implementations ${tree.duplicateImplementations.files}/${tree.duplicateImplementations.lines} counted as production overhead; ` +
    `other ${tree.other.files}/${tree.other.lines}.`
  const churnText =
    `Cumulative diff churn: total +${churn.total.added} added, -${churn.total.deleted} deleted; ` +
    `authored +${churn.authoredImplementation.added}/-${churn.authoredImplementation.deleted}; ` +
    `generated +${churn.generatedArtifacts.added}/-${churn.generatedArtifacts.deleted}; ` +
    `tests +${churn.tests.added}/-${churn.tests.deleted}; ` +
    `documentation +${churn.documentation.added}/-${churn.documentation.deleted}; ` +
    `configuration +${churn.configuration.added}/-${churn.configuration.deleted}; ` +
    `duplicate implementations +${churn.duplicateImplementations.added}/-${churn.duplicateImplementations.deleted}.`
  const duplicatesText = `Hand-maintained duplicate implementations counted as production overhead: ${
    normalized.productionOverhead.duplicateImplementations.length === 0
      ? 'none'
      : normalized.productionOverhead.duplicateImplementations
          .map(
            (entry) =>
              `${entry.path} duplicates ${entry.duplicateOf} (${entry.reason}, ${entry.lines} line(s))`,
          )
          .join('; ')
  } (${normalized.productionOverhead.duplicateImplementationLines} line(s) total).`
  const helpersText =
    `Helpers: single-use ${helpers.singleUse.length === 0 ? 'none' : helpers.singleUse.join(', ')}; ` +
    `unused ${helpers.unused.length === 0 ? 'none' : helpers.unused.join(', ')}; ` +
    `duplicate declarations ${duplicateNameList(helpers.duplicateDeclarations)}; ` +
    `duplicate exports ${duplicateNameList(helpers.duplicateExports)}.`
  const compatibilityText =
    `Compatibility surface: required public API ${surface.requiredPublicApi.length}, unnecessary ${surface.unnecessary.length}; ` +
    `aliases ${surface.aliases.length}, wrappers ${surface.wrappers.length}, duplicated constructors ${surface.duplicatedConstructors.length}, unused placeholders ${surface.unusedPlaceholders.length}.`
  return (
    <div className="mt-1 flex flex-col gap-1 border-t border-rule pt-1">
      <p className="text-caption text-muted">
        Normalized snapshot base {normalized.snapshot.baseCommit} head{' '}
        {normalized.snapshot.headCommit} tree {normalized.snapshot.treeHash}
      </p>
      <p className="text-body-sm text-text-2">{finalTreeText}</p>
      <p className="text-body-sm text-text-2">{churnText}</p>
      <p className="text-body-sm text-text">{duplicatesText}</p>
      <p className="text-body-sm text-text-2">{helpersText}</p>
      <p className="text-body-sm text-text-2">{compatibilityText}</p>
      {entries.length === 0 ? null : (
        <ul className="flex list-none flex-col gap-0.5 p-0">
          {entries.map((entry) => (
            <li
              key={`${entry.kind}:${entry.file}:${entry.name}:${entry.listed}`}
              className="text-caption break-all text-muted"
            >
              {entry.listed} {entry.kind} {entry.name}
              {entry.target === undefined ? '' : ` -> ${entry.target}`} in {entry.file}
              {entry.declaration === undefined ? '' : ` (declared by ${entry.declaration})`}
            </li>
          ))}
        </ul>
      )}
      <p className="text-caption text-muted">
        No universal size threshold applies: these figures are recorded measures, and breach
        approval remains an owner gate.
      </p>
    </div>
  )
}

function Blocker({ text, next }: { text: string; next: string }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-control border border-rule bg-surface px-3 py-2">
      <p className="flex items-center gap-2 text-body-sm text-text">
        <Icon name="lock" className="text-bad" />
        {text}
      </p>
      <p className="text-body-sm text-text-2">{next}</p>
    </div>
  )
}

function RefusalPanel({
  refusal,
  title,
  extra,
}: {
  refusal: Refusal
  title: string
  extra?: React.ReactNode
}) {
  return (
    <div
      role="alert"
      className="flex flex-col gap-1 rounded-card border border-bad bg-surface px-3 py-3"
    >
      <h3 className="flex items-center gap-2 text-body-sm font-semibold text-text">
        <Icon name="alert" className="text-bad" />
        {title}
      </h3>
      <p className="text-body-sm break-words text-text">{refusal.message}</p>
      {refusal.why === undefined ? null : (
        <p className="text-body-sm text-text-2">Why: {refusal.why}</p>
      )}
      {refusal.fix === undefined ? null : (
        <p className="text-body-sm text-text-2">What to do: {refusal.fix}</p>
      )}
      {refusal.preserved === undefined ? null : (
        <p className="text-body-sm text-muted">Preserved: {refusal.preserved}</p>
      )}
      <p className="font-mono text-body-sm text-text">{refusal.code}</p>
      {extra ?? null}
    </div>
  )
}

function NoteControls({
  note,
  entries,
  pendingKey,
  waiveReason,
  convertChoice,
  convertDraft,
  onWaiveReason,
  onConvertChoice,
  onConvertDraft,
  onWaive,
  onConvert,
}: {
  note: AdvisorNote
  entries: CriterionEntry[]
  pendingKey: string | null
  waiveReason: string
  convertChoice: string
  convertDraft: EntryDraft
  onWaiveReason(value: string): void
  onConvertChoice(value: string): void
  onConvertDraft(draft: EntryDraft): void
  onWaive(): void
  onConvert(): void
}) {
  const disposition = note.disposition
  return (
    <li className="flex flex-col gap-2 rounded-control border border-rule bg-surface-2 px-3 py-2">
      <p className="text-body-sm text-text">
        <span className="font-mono">{note.id}</span>: {note.text}
      </p>
      {note.evidence === undefined || note.evidence.length === 0 ? null : (
        <p className="text-caption text-muted">Evidence: {note.evidence.join(', ')}</p>
      )}
      {disposition === undefined ? null : (
        <p className="text-body-sm text-text-2">
          {disposition.kind === 'converted' ? (
            <>
              <Icon name="convert" /> Converted to criterion {disposition.criterionId} by{' '}
              {disposition.by} at {disposition.at}.
            </>
          ) : (
            <>
              <Icon name="waive" /> Waived by {disposition.by} at {disposition.at}
              {disposition.reason === undefined ? '.' : `, reason: ${disposition.reason}.`}
            </>
          )}
        </p>
      )}
      {disposition !== undefined ? null : (
        <>
          <div className="flex flex-wrap items-start gap-2">
            <Textarea
              label={`Waive reason for advisor note ${note.id} (optional)`}
              value={waiveReason}
              onChange={onWaiveReason}
              rows={2}
            />
            <Button
              pending={pendingKey === `waive-${note.id}`}
              aria-label={`Waive advisor note ${note.id}`}
              onClick={onWaive}
            >
              <Icon name="waive" />
              Waive note {note.id}
            </Button>
          </div>
          <div className="flex flex-col gap-2 border-t border-rule pt-2">
            <div className="flex flex-wrap items-start gap-2">
              <Select
                label={`Convert advisor note ${note.id} to criterion`}
                value={convertChoice}
                options={entries.map((entry) => ({ value: entry.id, label: entry.id }))}
                onChange={onConvertChoice}
              />
              <Button
                pending={pendingKey === `convert-${note.id}`}
                aria-label={`Convert advisor note ${note.id}`}
                onClick={onConvert}
              >
                <Icon name="convert" />
                Convert note {note.id}
              </Button>
            </div>
            <p className="text-caption text-muted">
              Or convert it to a new named check by filling the fields below (leave both behaviour
              fields empty to convert to the chosen existing criterion).
            </p>
            <TextInput
              label={`New check id for advisor note ${note.id}`}
              value={convertDraft.id}
              onChange={(value) => onConvertDraft({ ...convertDraft, id: value })}
            />
            <div className="flex flex-wrap items-start gap-2">
              <Select
                label={`New check tier for advisor note ${note.id}`}
                value={convertDraft.tier}
                options={TIER_OPTIONS}
                onChange={(value) => onConvertDraft({ ...convertDraft, tier: value as ProofTier })}
              />
            </div>
            <Textarea
              label={`New check current behaviour for advisor note ${note.id}`}
              value={convertDraft.currentBehaviour}
              onChange={(value) => onConvertDraft({ ...convertDraft, currentBehaviour: value })}
              rows={2}
            />
            <Textarea
              label={`New check expected behaviour for advisor note ${note.id}`}
              value={convertDraft.expectedBehaviour}
              onChange={(value) => onConvertDraft({ ...convertDraft, expectedBehaviour: value })}
              rows={2}
            />
            <Textarea
              label={`New check evidence for advisor note ${note.id}, one pointer per line`}
              value={convertDraft.evidenceText}
              onChange={(value) => onConvertDraft({ ...convertDraft, evidenceText: value })}
              rows={2}
            />
          </div>
        </>
      )}
    </li>
  )
}
