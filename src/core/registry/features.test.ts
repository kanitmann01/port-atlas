import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PortItem } from '../../shared/contracts.ts'
import type { DiscoveredFeature } from '../../shared/proposal.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { featureCoverage, loadFeatures, nextFeatureNumber, saveFeatures } from './features.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const dirs: string[] = []

function throwawayRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-features-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

const feature = (fields: Partial<DiscoveredFeature> & { id: string }): DiscoveredFeature => ({
  signature: `tier2|${fields.id}|legacy-app:Symbol/a`,
  tier: 'tier2',
  title: `Feature ${fields.id}`,
  area: 'ask',
  sourceNodeIds: ['legacy-app:Symbol/a'],
  evidence: ['legacy-app:src/ask.py:1'],
  confidence: 0.5,
  proposalKey: 'run-x/P-001',
  acceptedAt: ISO,
  acceptedBy: 'owner',
  ...fields,
})

const item = (fields: Partial<PortItem> & { id: string }): PortItem => ({
  schemaVersion: 1,
  title: `Item ${fields.id}`,
  area: 'ask',
  parity: 'none',
  sourceNodeIds: [],
  links: [],
  tickets: [],
  ...fields,
})

describe('discovered features store (ticket #146)', () => {
  it('reads a missing file as empty and round-trips through the atomic writer', () => {
    const registryDir = throwawayRegistry()
    expect(loadFeatures(registryDir)).toEqual([])
    const entries = [feature({ id: 'DF-001' }), feature({ id: 'DF-002', signature: 'tier2|x|y' })]
    saveFeatures(registryDir, entries)
    expect(loadFeatures(registryDir)).toEqual(entries)
    expect(nextFeatureNumber(entries)).toBe(3)
    expect(nextFeatureNumber([])).toBe(1)
  })

  it('refuses a corrupt features file by name, including duplicate signatures', () => {
    const registryDir = throwawayRegistry()
    writeFileSync(join(registryDir, 'features.json'), '{not json', 'utf8')
    expect(() => loadFeatures(registryDir)).toThrow(AtlasError)
    try {
      loadFeatures(registryDir)
    } catch (error) {
      expect((error as AtlasError).code).toBe(ATLAS_CODES.featuresInvalid)
      expect((error as AtlasError).message).toContain('features.json')
    }

    const duplicate = throwawayRegistry()
    mkdirSync(duplicate, { recursive: true })
    writeFileSync(
      join(duplicate, 'features.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          feature({ id: 'DF-001', signature: 'tier2|same|legacy-app:Symbol/a' }),
          feature({ id: 'DF-002', signature: 'tier2|same|legacy-app:Symbol/a' }),
        ],
      }),
      'utf8',
    )
    expect(() => loadFeatures(duplicate)).toThrow(/features\.json/)
  })

  it('reports covered, partially covered and uncovered features over non-skipped items only', () => {
    const features = [
      feature({
        id: 'DF-001',
        sourceNodeIds: ['legacy-app:Symbol/a', 'legacy-app:Symbol/b'],
      }),
      feature({
        id: 'DF-002',
        sourceNodeIds: ['legacy-app:Symbol/b', 'legacy-app:Symbol/c'],
      }),
      feature({
        id: 'DF-003',
        sourceNodeIds: ['legacy-app:Symbol/z'],
      }),
      feature({
        id: 'DF-004',
        sourceNodeIds: ['legacy-app:Symbol/skipped'],
      }),
    ]
    const items = [
      item({ id: 'F-001', sourceNodeIds: ['legacy-app:Symbol/a', 'legacy-app:Symbol/b'] }),
      item({
        id: 'F-002',
        sourceNodeIds: ['legacy-app:Symbol/skipped'],
        decisionRefs: ['decision-1'],
      }),
    ]
    expect(featureCoverage(features, items)).toEqual([
      {
        featureId: 'DF-001',
        status: 'covered',
        coveredNodeIds: ['legacy-app:Symbol/a', 'legacy-app:Symbol/b'],
        uncoveredNodeIds: [],
      },
      {
        featureId: 'DF-002',
        status: 'partially-covered',
        coveredNodeIds: ['legacy-app:Symbol/b'],
        uncoveredNodeIds: ['legacy-app:Symbol/c'],
      },
      {
        featureId: 'DF-003',
        status: 'uncovered',
        coveredNodeIds: [],
        uncoveredNodeIds: ['legacy-app:Symbol/z'],
      },
      {
        featureId: 'DF-004',
        status: 'uncovered',
        coveredNodeIds: [],
        uncoveredNodeIds: ['legacy-app:Symbol/skipped'],
      },
    ])
  })
})
