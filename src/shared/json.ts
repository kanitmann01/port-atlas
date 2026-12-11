import { z } from 'zod'

/**
 * Any JSON-compatible value. Node and edge `props` hold these, so every
 * consumer can rely on plain data that survives a SQLite text column.
 */
export const jsonSchema = z.json()
export type Json = z.infer<typeof jsonSchema>

/** A JSON object, the shape of `props` on nodes and edges. */
export const jsonObjectSchema = z.record(z.string(), jsonSchema)
export type JsonObject = z.infer<typeof jsonObjectSchema>

/**
 * Recursively sort the keys of every object (arrays keep their order), so a
 * serialized record is canonical: two equal values always print the same.
 */
export function sortKeysDeep(value: Json): Json {
  if (Array.isArray(value)) return value.map((entry) => sortKeysDeep(entry))
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, Json> = {}
    for (const key of Object.keys(value).sort()) {
      const entry = (value as Record<string, Json>)[key]
      if (entry !== undefined) sorted[key] = sortKeysDeep(entry)
    }
    return sorted
  }
  return value
}

/** Canonical JSON: sorted keys, no whitespace. */
export function canonicalJson(value: Json): string {
  return JSON.stringify(sortKeysDeep(value))
}

/** A validated record, already JSON-shaped, as the Json type. */
export function asJson(value: unknown): Json {
  return value as Json
}
