import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type DocumentedFlow, documentedFlowSchema } from '../../extract/flows/shapes.ts'
import { asJson } from '../../shared/json.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { writeJsonAtomic } from './write.ts'

/** The tracked folder holding one JSON file per accepted proposed flow. */
export const FLOWS_DIR = 'flows'

/** The file one flow lives in: its node id with unsafe characters dashed. */
export function flowPath(registryDir: string, flowId: string): string {
  const name = flowId.replace(/[^A-Za-z0-9._-]+/g, '-')
  return join(registryDir, FLOWS_DIR, `${name}.json`)
}

/**
 * Read the registry flows under `<registryDir>/flows/*.json`, in file name
 * order. A missing folder means no accepted proposed flows yet. A file that
 * is not valid JSON or does not match the flow schema is refused by name.
 */
export function loadFlows(
  registryDir: string,
  options: { includeValidationOnly?: boolean } = {},
): DocumentedFlow[] {
  const dir = join(registryDir, FLOWS_DIR)
  if (!existsSync(dir)) return []
  const names = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
  const flows: DocumentedFlow[] = []
  for (const name of names) {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    } catch {
      throw new AtlasError({
        code: ATLAS_CODES.itemInvalid,
        message: `Flow file ${name} is not valid JSON`,
        why: `${join(dir, name)} could not be parsed`,
        fix: 'Fix the JSON in the flow file, or remove it from the flows folder',
        preserved: 'nothing was changed',
      })
    }
    const parsed = documentedFlowSchema.safeParse(raw)
    if (!parsed.success) {
      const why = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')
      throw new AtlasError({
        code: ATLAS_CODES.itemInvalid,
        message: `Flow file ${name} does not match the flow schema`,
        why,
        fix: 'Fix the flow file so it matches the documented flow schema, or remove it',
        preserved: 'nothing was changed',
      })
    }
    if (parsed.data.validationOnly === true && options.includeValidationOnly !== true) continue
    flows.push(parsed.data)
  }
  return flows
}

/** One accepted flow by its Flow node id, or null when no record carries it. */
export function findFlow(registryDir: string, flowId: string): DocumentedFlow | null {
  return loadFlows(registryDir).find((flow) => flow.id === flowId) ?? null
}

/**
 * Write one accepted flow through the atomic writer, validated as a whole
 * against the documented flow schema, so a bad record writes nothing.
 */
export function saveFlow(registryDir: string, flow: DocumentedFlow): DocumentedFlow {
  const validated = documentedFlowSchema.parse(flow)
  const path = flowPath(registryDir, validated.id)
  if (validated.validationOnly === true && existsSync(path)) {
    let existing: DocumentedFlow | undefined
    try {
      const parsed = documentedFlowSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
      if (parsed.success) existing = parsed.data
    } catch {
      existing = undefined
    }
    if (existing === undefined) {
      // A corrupt production file is never replaced by a validation write.
      throw new AtlasError({
        code: ATLAS_CODES.itemInvalid,
        message: `Flow file ${validated.id} is not valid JSON or does not match the flow schema`,
        why: `${path} could not be read as a documented flow`,
        fix: 'Fix the flow file so it matches the documented flow schema, or remove it',
        preserved: 'nothing was changed',
      })
    }
    if (existing.validationOnly !== true) return existing
  }
  writeJsonAtomic(path, asJson(validated))
  return validated
}
