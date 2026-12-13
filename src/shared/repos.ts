/**
 * Repository naming shared by the graph contracts: a name is whatever token
 * the workspace settings choose (see src/core/workspace/config.ts), never a
 * built-in pair. This module imports nothing so ids.ts and contracts.ts can
 * both use it without a cycle.
 */

/**
 * A repository name from settings: any configured token, since node ids key
 * by whatever name the workspace settings choose.
 */
export type RepositoryName = string

/** One safe node id token: no colon, slash or space, so ids stay parseable. */
export const REPOSITORY_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Whether a value is one safe repository token for a node id source. */
export function isRepositoryToken(value: string): boolean {
  return REPOSITORY_TOKEN_PATTERN.test(value)
}
