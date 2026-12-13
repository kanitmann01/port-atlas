/**
 * The built-in pair of repositories: the defaults workspace settings start
 * from. Settings may name any pair beside them (see
 * src/core/workspace/config.ts), and behaviour reads the configured names;
 * these constants stay only as the defaults. This module imports nothing so
 * ids.ts and contracts.ts can both use it without a cycle.
 */
export const SOURCE_REPOSITORY = 'agent-desk'
export const TARGET_REPOSITORY = 'nexuus-bot'
export const REPOSITORY_NAMES = [SOURCE_REPOSITORY, TARGET_REPOSITORY] as const

/**
 * A repository name from settings, widened to any configured token: node ids
 * key by whatever name the workspace settings choose, so the type is the
 * settings token, not only the built-in pair.
 */
export type RepositoryName = string

/** One safe node id token: no colon, slash or space, so ids stay parseable. */
export const REPOSITORY_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Whether a value is one safe repository token for a node id source. */
export function isRepositoryToken(value: string): boolean {
  return REPOSITORY_TOKEN_PATTERN.test(value)
}
