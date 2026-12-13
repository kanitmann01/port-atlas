/**
 * The built-in pair of repositories: the defaults workspace settings start
 * from. Settings may name any pair beside them (see
 * src/core/workspace/config.ts), while existing behaviour still uses these
 * constants. This module imports nothing so ids.ts and contracts.ts can both
 * use it without a cycle.
 */
export const SOURCE_REPOSITORY = 'agent-desk'
export const TARGET_REPOSITORY = 'nexuus-bot'
export const REPOSITORY_NAMES = [SOURCE_REPOSITORY, TARGET_REPOSITORY] as const
export type RepositoryName = (typeof REPOSITORY_NAMES)[number]
