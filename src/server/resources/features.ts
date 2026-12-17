import type { Hono } from 'hono'
import { AtlasError } from '../../core/errors.ts'
import { isValidationWorkspace } from '../../core/identity/store.ts'
import { featureCoverage, loadFeatures } from '../../core/registry/features.ts'
import { loadPortItems } from '../../core/registry/items.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { failWithCode } from '../security.ts'

/**
 * GET /api/features (ticket #155): every discovered feature with its
 * coverage against the port items, newest acceptance last. Discovery is
 * stage one of the journey, so the records the Items summary only counts
 * are browsable here in full: title, tier, area, evidence, rationale,
 * source nodes and the covered and uncovered node split. A corrupt
 * features file refuses coded through the store, exactly as the items
 * summary read does. This route only reads.
 *
 * Selection from a feature goes through POST /api/items/select with the
 * feature id; this resource never derives a unit itself.
 */
export function featuresResource(app: Hono, context: ResourceContext): void {
  app.get('/api/features', (c) => {
    const registryDir = context.workspace.registryDir
    try {
      const features = loadFeatures(registryDir, {
        includeValidationOnly: isValidationWorkspace(registryDir),
      })
      const coverageById = new Map(
        featureCoverage(features, loadPortItems(registryDir), registryDir).map((entry) => [
          entry.featureId,
          entry,
        ]),
      )
      return c.json({
        features: features.map((feature) => {
          const coverage = coverageById.get(feature.id)
          return {
            ...feature,
            coverage: coverage?.status ?? 'uncovered',
            coveredNodeIds: coverage?.coveredNodeIds ?? [],
            uncoveredNodeIds: coverage?.uncoveredNodeIds ?? [...feature.sourceNodeIds],
          }
        }),
      })
    } catch (error) {
      if (error instanceof AtlasError) {
        return failWithCode(c, {
          code: error.code,
          message: error.message,
          why: error.why,
          fix: error.fix,
          preserved: error.preserved,
        })
      }
      return failWithCode(c, {
        code: SERVER_CODES.internal,
        message: 'The discovered features did not load',
        why: error instanceof Error ? error.message : String(error),
        fix: 'Fix the features file in the registry, then reload this screen',
      })
    }
  })
}
