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
