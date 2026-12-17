import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { ATLAS_CODES } from '../core/errors.ts'
import { SERVER_CODES } from './codes.ts'

/**
 * One table from an error code to its HTTP status. A caller's mistake is 4xx
 * (bad parameters, a bad commit), a broken workspace or tool is 5xx, and the
 * security rejections have their own meaning: 401 without a session, 403 from
 * a foreign origin or host. An unknown code is a server failure.
 */
const STATUS_BY_CODE: Record<string, ContentfulStatusCode> = {
  [SERVER_CODES.badRequest]: 400,
  [SERVER_CODES.originRejected]: 403,
  [SERVER_CODES.hostRejected]: 403,
  [SERVER_CODES.originRequired]: 403,
  [SERVER_CODES.tokenInvalid]: 401,
  [SERVER_CODES.unauthenticated]: 401,
  [SERVER_CODES.notFound]: 404,
  [SERVER_CODES.jobNotFound]: 404,
  [SERVER_CODES.itemNotFound]: 404,
  [ATLAS_CODES.itemUnknown]: 404,
  [ATLAS_CODES.itemInvalid]: 500,
  [ATLAS_CODES.noBuild]: 409,
  [ATLAS_CODES.itemSeedEmpty]: 409,
  [ATLAS_CODES.itemDeriveInvalid]: 400,
  [ATLAS_CODES.itemDeriveConflict]: 409,
  [ATLAS_CODES.featuresInvalid]: 500,
  [ATLAS_CODES.discoveryInvalid]: 500,
  [ATLAS_CODES.discoveryUnknown]: 404,
  [ATLAS_CODES.discoveryStale]: 409,
  [ATLAS_CODES.discoverySourceMismatch]: 409,
  [ATLAS_CODES.queueSourceOverlap]: 409,
  [ATLAS_CODES.criteriaMissing]: 404,
  [ATLAS_CODES.criteriaNoteUnknown]: 404,
  [ATLAS_CODES.criteriaStaleRevision]: 409,
  [ATLAS_CODES.criteriaGateBlocked]: 409,
  [ATLAS_CODES.criteriaCriterionUnknown]: 400,
  [ATLAS_CODES.queueInvalid]: 500,
  [ATLAS_CODES.queueNotQueued]: 404,
  [ATLAS_CODES.queueNotReady]: 409,
  [ATLAS_CODES.queueAlreadyAssigned]: 409,
  [ATLAS_CODES.queueNotAssigned]: 409,
  [ATLAS_CODES.queueLimitReached]: 409,
  [ATLAS_CODES.queueTargetInSource]: 409,
  [ATLAS_CODES.boardProofMissing]: 409,
  [ATLAS_CODES.boardStaleProofDigest]: 409,
  [ATLAS_CODES.boardExceptionUnknown]: 404,
  [ATLAS_CODES.boardGateBlocked]: 409,
  [ATLAS_CODES.boardStaleRevision]: 409,
  [ATLAS_CODES.boardAlreadyConfirmed]: 409,
  [ATLAS_CODES.checklistInvalid]: 500,
  [ATLAS_CODES.checklistEntryUnknown]: 404,
  [ATLAS_CODES.checklistStaleRevision]: 409,
  [ATLAS_CODES.checklistProofRequired]: 400,
  [ATLAS_CODES.checklistProofMismatch]: 409,
  [ATLAS_CODES.checklistNotHolder]: 403,
  [ATLAS_CODES.checklistLinkRequired]: 409,
  [ATLAS_CODES.checklistAlreadyDone]: 409,
  [ATLAS_CODES.checklistParentInvalid]: 400,
  [ATLAS_CODES.ticketUnknown]: 404,
  [ATLAS_CODES.issueCreationDeferred]: 409,
  // Proposal review (ticket #97, D33): unknown is 404, a recorded decision
  // conflicts (409), a duplicate or an uneditable field is the caller's
  // mistake (400), and an invalid stored proposal is a broken cache (500,
  // matching queueInvalid).
  [ATLAS_CODES.proposalUnknown]: 404,
  [ATLAS_CODES.proposalDecided]: 409,
  [ATLAS_CODES.proposalPending]: 409,
  [ATLAS_CODES.proposalNotEditable]: 400,
  [ATLAS_CODES.duplicateInvalid]: 400,
  [ATLAS_CODES.ontologyApproved]: 409,
  [ATLAS_CODES.proposalInvalid]: 500,
  // Identity, delegation and validation (D38, D42, issue #198).
  [ATLAS_CODES.identityStoreInvalid]: 500,
  [ATLAS_CODES.identityInvalid]: 400,
  [ATLAS_CODES.identityUnknown]: 403,
  [ATLAS_CODES.identityCredentialRequired]: 403,
  [ATLAS_CODES.identityCredentialInvalid]: 403,
  [ATLAS_CODES.identitySpoofRefused]: 403,
  [ATLAS_CODES.identityOwnerRequired]: 403,
  [ATLAS_CODES.identityDelegationRequired]: 403,
  [ATLAS_CODES.identityDenied]: 403,
  [ATLAS_CODES.validationWorkspaceRequired]: 403,
  [ATLAS_CODES.validationWriteUnsupported]: 403,
  [ATLAS_CODES.identityAnnotationInvalid]: 500,
  [SERVER_CODES.nodeNotFound]: 404,
  [SERVER_CODES.ticketNotFound]: 404,
  [SERVER_CODES.consoleMissing]: 503,
  [SERVER_CODES.consoleStale]: 503,
  [SERVER_CODES.internal]: 500,

  [ATLAS_CODES.usage]: 400,
  [ATLAS_CODES.commitUnknown]: 400,
  [ATLAS_CODES.workspaceMissing]: 500,
  [ATLAS_CODES.configInvalid]: 500,
  [ATLAS_CODES.repoMissing]: 500,
  [ATLAS_CODES.repoNotGit]: 500,
  [ATLAS_CODES.gitFailed]: 500,
  [ATLAS_CODES.exportFailed]: 500,
  [ATLAS_CODES.substrateMissing]: 500,
  [ATLAS_CODES.substrateFailed]: 500,
  [ATLAS_CODES.extractorFailed]: 500,
  [ATLAS_CODES.graphInvalid]: 500,
  [ATLAS_CODES.loadFailed]: 500,
}

export function statusForCode(code: string): ContentfulStatusCode {
  return STATUS_BY_CODE[code] ?? 500
}
