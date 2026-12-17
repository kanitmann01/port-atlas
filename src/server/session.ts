import { randomBytes, timingSafeEqual } from 'node:crypto'

export const SESSION_COOKIE = 'atlas_session'

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function cookieValue(header: string | undefined, name: string): string | null {
  if (header === undefined) return null
  for (const part of header.split(';')) {
    const equals = part.indexOf('=')
    if (equals === -1) continue
    if (part.slice(0, equals).trim() === name) return part.slice(equals + 1).trim()
  }
  return null
}

/**
 * The per-launch session: one random token, printed once and dead after its
 * first exchange, swapped for one random cookie value kept in memory.
 */
export class SessionStore {
  private liveToken: string | null
  private readonly cookie: string
  private activeIdentity: string | null

  constructor() {
    this.liveToken = randomBytes(32).toString('base64url')
    this.cookie = randomBytes(32).toString('base64url')
    this.activeIdentity = null
  }

  /** The token while it is still unused; null once it has been exchanged. */
  get token(): string | null {
    return this.liveToken
  }

  /** The identity id the session currently acts as; null before the handshake. */
  get identityId(): string | null {
    return this.activeIdentity
  }

  /** Bind the session to a configured identity id (at handshake or by switch). */
  setIdentityId(identityId: string): void {
    this.activeIdentity = identityId
  }

  /** Spend the token if it matches. A wrong token changes nothing. */
  exchange(candidate: string): boolean {
    if (this.liveToken === null) return false
    if (!constantTimeEqual(candidate, this.liveToken)) return false
    this.liveToken = null
    return true
  }

  /** The Set-Cookie value: HttpOnly, SameSite=Strict, not Secure (loopback has no TLS). */
  cookieHeader(): string {
    return `${SESSION_COOKIE}=${this.cookie}; HttpOnly; SameSite=Strict; Path=/`
  }

  isAuthenticated(cookieHeader: string | undefined): boolean {
    const value = cookieValue(cookieHeader, SESSION_COOKIE)
    return value !== null && constantTimeEqual(value, this.cookie)
  }
}
