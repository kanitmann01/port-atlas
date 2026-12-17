import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type PortItem, portItemSchema } from '../../shared/contracts.ts'
import { asJson } from '../../shared/json.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { isValidationWorkspace } from '../identity/store.ts'
import { writeJsonAtomic } from './write.ts'

/** The tracked folder holding one JSON file per port item. */
export const ITEMS_DIR = 'items'

/**
 * Read the registry items under `<registryDir>/items/*.json`, in file name
 * order. A missing folder means an empty registry, not an error. A file that
 * is not valid JSON or does not match the item schema is refused by name, so
 * a corrupt item never silently vanishes from status or counts.
 *
 * Items marked `validationOnly` belong to an isolated validation simulation.
 * Production-classified workspaces never see them; a validation-classified
 * workspace sees both its simulation items and any base items by default.
 * Pass `includeValidationOnly: false` to read production items only, or true
 * to include simulation items explicitly.
 */
export function loadPortItems(
  registryDir: string,
  options: { includeValidationOnly?: boolean } = {},
): PortItem[] {
  const dir = join(registryDir, ITEMS_DIR)
  if (!existsSync(dir)) return []
  const names = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
  const items: PortItem[] = []
  const includeValidation = options.includeValidationOnly ?? isValidationWorkspace(registryDir)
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
    if (parsed.data.validationOnly === true && !includeValidation) continue
    items.push(parsed.data)
  }
  return items
}

/** True when this item is an isolated validation simulation item in a validation workspace. */
export function isValidationSimulationItem(
  registryDir: string,
  item: Pick<PortItem, 'validationOnly'>,
): boolean {
  return item.validationOnly === true && isValidationWorkspace(registryDir)
}

/** The file one item lives in: `<registryDir>/items/<id>.json`. */
export function itemPath(registryDir: string, itemId: string): string {
  return join(registryDir, ITEMS_DIR, `${itemId}.json`)
}

/** One item by id, or null when no item file carries that id. */
export function findPortItem(
  registryDir: string,
  itemId: string,
  options: { includeValidationOnly?: boolean } = {},
): PortItem | null {
  return loadPortItems(registryDir, options).find((item) => item.id === itemId) ?? null
}

/**
 * One item by id, or an error that names the id: the writers that mutate an
 * item (criteria drafts, dispositions, approvals) refuse an unknown item
 * instead of inventing one.
 */
export function requirePortItem(
  registryDir: string,
  itemId: string,
  options: { includeValidationOnly?: boolean } = {},
): PortItem {
  const item = findPortItem(registryDir, itemId, options)
  if (item !== null) return item
  throw new AtlasError({
    code: ATLAS_CODES.itemUnknown,
    message: `No port item ${itemId}`,
    why: `No file under ${join(registryDir, ITEMS_DIR)} carries the id ${itemId}`,
    fix: 'Read the item ids from the registry items folder, then retry',
    preserved: 'nothing was changed',
  })
}

/**
 * Write one item back through the one atomic writer, validated as a whole, so
 * a mutation that breaks the item schema writes nothing.
 */
export function savePortItem(registryDir: string, item: PortItem): PortItem {
  const validated = portItemSchema.parse(item)
  writeJsonAtomic(itemPath(registryDir, validated.id), asJson(validated))
  return validated
}
