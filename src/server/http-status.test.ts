import { describe, expect, it } from 'vitest'
import { ATLAS_CODES } from '../core/errors.ts'
import { SERVER_CODES } from './codes.ts'
import { statusForCode } from './http-status.ts'

// Expected statuses come from what each failure means to a caller, not from
// the table: a bad request is the caller's fault (4xx), a broken workspace or
// tooling is the server's (5xx), and a missing thing is 404.
const TABLE: Array<[string, number]> = [
  [SERVER_CODES.badRequest, 400],
  [SERVER_CODES.originRejected, 403],
  [SERVER_CODES.hostRejected, 403],
  [SERVER_CODES.originRequired, 403],
  [SERVER_CODES.tokenInvalid, 401],
  [SERVER_CODES.unauthenticated, 401],
  [SERVER_CODES.notFound, 404],
  [SERVER_CODES.jobNotFound, 404],
  [SERVER_CODES.jobResultNotFound, 404],
  [SERVER_CODES.nodeNotFound, 404],
  [SERVER_CODES.ticketNotFound, 404],
  [SERVER_CODES.itemNotFound, 404],
  [SERVER_CODES.consoleMissing, 503],
  [SERVER_CODES.consoleStale, 503],
  [SERVER_CODES.internal, 500],
  [ATLAS_CODES.usage, 400],
  [ATLAS_CODES.commitUnknown, 400],
  [ATLAS_CODES.workspaceMissing, 500],
  [ATLAS_CODES.configInvalid, 500],
  [ATLAS_CODES.repoMissing, 500],
  [ATLAS_CODES.repoNotGit, 500],
  [ATLAS_CODES.gitFailed, 500],
  [ATLAS_CODES.exportFailed, 500],
  [ATLAS_CODES.substrateMissing, 500],
  [ATLAS_CODES.substrateFailed, 500],
  [ATLAS_CODES.extractorFailed, 500],
  [ATLAS_CODES.graphInvalid, 500],
  [ATLAS_CODES.loadFailed, 500],
  [ATLAS_CODES.itemUnknown, 404],
  [ATLAS_CODES.criteriaMissing, 404],
  [ATLAS_CODES.criteriaNoteUnknown, 404],
  [ATLAS_CODES.criteriaStaleRevision, 409],
  [ATLAS_CODES.criteriaGateBlocked, 409],
  [ATLAS_CODES.criteriaCriterionUnknown, 400],
  [ATLAS_CODES.proposalUnknown, 404],
  [ATLAS_CODES.proposalDecided, 409],
  [ATLAS_CODES.proposalPending, 409],
  [ATLAS_CODES.proposalNotEditable, 400],
  [ATLAS_CODES.duplicateInvalid, 400],
  [ATLAS_CODES.ontologyApproved, 409],
  [ATLAS_CODES.jobNotFound, 404],
  [ATLAS_CODES.jobNotRetryable, 409],
  [ATLAS_CODES.jobRetryActive, 409],
  [ATLAS_CODES.jobRetryInProgress, 409],
  [ATLAS_CODES.jobRetryPrecondition, 409],
  [ATLAS_CODES.proposalInvalid, 500],
  ['ATLAS_SOMETHING_NEW', 500],
]

describe('the code to HTTP status table', () => {
  it('gives every known code the status its meaning calls for', () => {
    for (const [code, status] of TABLE) {
      expect(statusForCode(code), code).toBe(status)
    }
  })

  it('has a row for every server code', () => {
    for (const code of Object.values(SERVER_CODES)) {
      expect(
        TABLE.some(([known]) => known === code),
        code,
      ).toBe(true)
    }
  })
})
