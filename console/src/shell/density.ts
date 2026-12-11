export const DENSITIES = ['compact', 'default', 'comfortable'] as const
export type Density = (typeof DENSITIES)[number]

/**
 * Row heights for layout math (the virtual list's estimate). The stylesheet
 * still owns the rendered values; density.test.ts keeps the two in step.
 */
export const DENSITY_ROW_HEIGHT: Record<Density, number> = {
  compact: 32,
  default: 40,
  comfortable: 48,
}

export const DENSITY_STORAGE_KEY = 'port-atlas.density'

export function isDensity(value: unknown): value is Density {
  return typeof value === 'string' && (DENSITIES as readonly string[]).includes(value)
}

function readAll(): Record<string, string> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(DENSITY_STORAGE_KEY)
    if (raw === null) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const kept: Record<string, string> = {}
    for (const [view, value] of Object.entries(parsed)) {
      if (isDensity(value)) kept[view] = value
    }
    return kept
  } catch {
    return {}
  }
}

/** The density a view remembers, default when nothing valid is stored. */
export function loadDensity(view: string): Density {
  const stored = readAll()[view]
  return isDensity(stored) ? stored : 'default'
}

export function saveDensity(view: string, density: Density): void {
  if (typeof localStorage === 'undefined') return
  const all = readAll()
  all[view] = density
  localStorage.setItem(DENSITY_STORAGE_KEY, JSON.stringify(all))
}
