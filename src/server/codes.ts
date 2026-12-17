/** Codes the console server answers with, beside the core `ATLAS_CODES`. */
export const SERVER_CODES = {
  hostRejected: 'CONSOLE_HOST_REJECTED',
  originRejected: 'CONSOLE_ORIGIN_REJECTED',
  originRequired: 'CONSOLE_ORIGIN_REQUIRED',
  tokenInvalid: 'CONSOLE_TOKEN_INVALID',
  unauthenticated: 'CONSOLE_UNAUTHENTICATED',
  notFound: 'CONSOLE_NOT_FOUND',
  consoleMissing: 'CONSOLE_ASSETS_MISSING',
  consoleStale: 'CONSOLE_ASSETS_STALE',
  jobNotFound: 'CONSOLE_JOB_NOT_FOUND',
  jobResultNotFound: 'CONSOLE_JOB_RESULT_NOT_FOUND',
  itemNotFound: 'CONSOLE_ITEM_NOT_FOUND',
  nodeNotFound: 'CONSOLE_NODE_NOT_FOUND',
  ticketNotFound: 'CONSOLE_TICKET_NOT_FOUND',
  badRequest: 'CONSOLE_BAD_REQUEST',
  internal: 'CONSOLE_INTERNAL',
} as const
