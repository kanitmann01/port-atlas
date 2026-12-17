/** The rest of the error anatomy a usage error may carry. */
export interface UsageErrorDetails {
  why?: string
  fix?: string
  preserved?: string
}

/** A bad command line: reported with the usage text and exit code 2. */
export class UsageError extends Error {
  readonly why: string | undefined
  readonly fix: string | undefined
  readonly preserved: string | undefined

  constructor(message: string, details: UsageErrorDetails = {}) {
    super(message)
    this.name = 'UsageError'
    this.why = details.why
    this.fix = details.fix
    this.preserved = details.preserved
  }
}
