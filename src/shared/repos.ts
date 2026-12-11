/**
 * The two repositories of the port. Their names are constants of the product,
 * not derived from the folders that hold them: the source is always
 * agent-desk and the target always nexuus-bot. This module imports nothing so
 * ids.ts and contracts.ts can both use it without a cycle.
 */
export const SOURCE_REPOSITORY = 'agent-desk'
export const TARGET_REPOSITORY = 'nexuus-bot'
export const REPOSITORY_NAMES = [SOURCE_REPOSITORY, TARGET_REPOSITORY] as const
export type RepositoryName = (typeof REPOSITORY_NAMES)[number]
