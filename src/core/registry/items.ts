import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type PortItem, portItemSchema } from '../../shared/contracts.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'

/** The tracked folder holding one JSON file per port item. */
export const ITEMS_DIR = 'items'

/**
 * Read the registry items under `<registryDir>/items/*.json`, in file name
 * order. A missing folder means an empty registry, not an error. A file that
 * is not valid JSON or does not match the item schema is refused by name, so
 * a corrupt item never silently vanishes from status or counts.
 */
export function loadPortItems(registryDir: string): PortItem[] {
  const dir = join(registryDir, ITEMS_DIR)
  if (!existsSync(dir)) return []
  const names = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
  const items: PortItem[] = []
  for (const name of names) {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    } catch {
      throw new AtlasError({
        code: ATLAS_CODES.itemInvalid,
        message: `Item file ${name} is not valid JSON`,
        why: `${join(dir, name)} could not be parsed`,
        fix: 'Fix the JSON in the item file, or remove it from the items folder',
        preserved: 'nothing was changed',
      })
    }
    const parsed = portItemSchema.safeParse(raw)
    if (!parsed.success) {
      const why = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')
      throw new AtlasError({
        code: ATLAS_CODES.itemInvalid,
        message: `Item file ${name} does not match the item schema`,
        why,
        fix: 'Fix the item file so it matches the port item schema, or remove it',
        preserved: 'nothing was changed',
      })
    }
    items.push(parsed.data)
  }
  return items
}
