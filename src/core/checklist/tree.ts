import type { ChecklistEntry } from '../../shared/contracts.ts'

/**
 * The checklist tree walk shared by the store view and the published
 * render: depth-first order (roots in record order, children in record
 * order) and the depth of each entry (roots at 0, one per ancestor).
 * An entry whose parent is missing from the record reads as a root,
 * matching both former implementations.
 */
export function checklistTreeOrder<T extends ChecklistEntry>(entries: readonly T[]): T[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const childrenOf = new Map<string, T[]>()
  const roots: T[] = []
  for (const entry of entries) {
    if (entry.parentId === undefined || !byId.has(entry.parentId)) roots.push(entry)
    else {
      const siblings = childrenOf.get(entry.parentId) ?? []
      siblings.push(entry)
      childrenOf.set(entry.parentId, siblings)
    }
  }
  const ordered: T[] = []
  const visit = (entry: T): void => {
    ordered.push(entry)
    for (const child of childrenOf.get(entry.id) ?? []) visit(child)
  }
  for (const root of roots) visit(root)
  return ordered
}

/** The depth of every entry by id, computed once for the whole record. */
export function checklistDepthMap(entries: readonly ChecklistEntry[]): Map<string, number> {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const depths = new Map<string, number>()
  const depthFor = (entry: ChecklistEntry): number => {
    const known = depths.get(entry.id)
    if (known !== undefined) return known
    const parent = entry.parentId === undefined ? undefined : byId.get(entry.parentId)
    const depth = parent === undefined ? 0 : depthFor(parent) + 1
    depths.set(entry.id, depth)
    return depth
  }
  for (const entry of entries) depthFor(entry)
  return depths
}
