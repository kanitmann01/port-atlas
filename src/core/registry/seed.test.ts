import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Node } from '../../shared/contracts.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { loadPortItems, savePortItem } from './items.ts'
import { seedTier0Items } from './seed.ts'

const dirs: string[] = []

function tempRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-seed-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function capability(
  id: string,
  fields: { label?: string; props?: Record<string, unknown> } = {},
): Node {
  const repo = id.slice(0, id.indexOf(':'))
  return {
    id,
    repo,
    kind: 'Capability',
    label: fields.label ?? id,
    props: { tier: 'tier0', section: 'inbox', ...(fields.props ?? {}) },
    provenance: 'parsed',
    extractor: 'fixture',
  }
}

function sourceCapabilities(): Node[] {
  return [
    capability('agent-desk:Capability/zoom', { label: 'Zoom', props: { section: 'zoom' } }),
    capability('agent-desk:Capability/inbox', { label: 'Inbox', props: { section: 'inbox' } }),
    capability('agent-desk:Capability/ask', { label: 'Ask', props: { section: 'ask' } }),
  ]
}

describe('seedTier0Items', () => {
  it('creates exactly one item per source Tier 0 capability, F-001.. in node order', () => {
    const registryDir = tempRegistry()
    const result = seedTier0Items({
      registryDir,
      sourceRepo: 'agent-desk',
      capabilities: sourceCapabilities(),
    })
    expect(result).toEqual({
      createdIds: ['F-001', 'F-002', 'F-003'],
      skipped: [],
      sourceRepo: 'agent-desk',
    })
    const items = loadPortItems(registryDir)
    expect(items.map((item) => item.id)).toEqual(['F-001', 'F-002', 'F-003'])
    expect(items.map((item) => item.sourceNodeIds)).toEqual([
      ['agent-desk:Capability/ask'],
      ['agent-desk:Capability/inbox'],
      ['agent-desk:Capability/zoom'],
    ])
    expect(items[0]).toMatchObject({ title: 'Ask', area: 'ask', parity: 'none' })
    expect(items[0]?.links).toEqual([])
    expect(items[0]?.tickets).toEqual([])
    expect(items[0]?.proof).toBeUndefined()
    expect(items[0]?.criteria).toBeUndefined()
  })

  it('second seeding creates none and reports skips, never duplicating', () => {
    const registryDir = tempRegistry()
    seedTier0Items({
      registryDir,
      sourceRepo: 'agent-desk',
      capabilities: sourceCapabilities(),
    })
    const again = seedTier0Items({
      registryDir,
      sourceRepo: 'agent-desk',
      capabilities: sourceCapabilities(),
    })
    expect(again.createdIds).toEqual([])
    expect(again.skipped).toEqual([
      { nodeId: 'agent-desk:Capability/ask', reason: 'already-covered' },
      { nodeId: 'agent-desk:Capability/inbox', reason: 'already-covered' },
      { nodeId: 'agent-desk:Capability/zoom', reason: 'already-covered' },
    ])
    expect(loadPortItems(registryDir)).toHaveLength(3)
  })

  it('allocates from the maximum existing suffix plus one and skips a covered capability', () => {
    const registryDir = tempRegistry()
    savePortItem(registryDir, {
      schemaVersion: 1,
      id: 'F-007',
      title: 'Existing',
      area: 'ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:Capability/ask'],
      links: [],
      tickets: [],
    })
    const result = seedTier0Items({
      registryDir,
      sourceRepo: 'agent-desk',
      capabilities: sourceCapabilities(),
    })
    expect(result.createdIds).toEqual(['F-008', 'F-009'])
    expect(result.skipped).toEqual([
      { nodeId: 'agent-desk:Capability/ask', reason: 'already-covered' },
    ])
    const created = loadPortItems(registryDir).filter((item) => item.id !== 'F-007')
    expect(created.map((item) => item.sourceNodeIds)).toEqual([
      ['agent-desk:Capability/inbox'],
      ['agent-desk:Capability/zoom'],
    ])
  })

  it('skips the unknown-fallback bucket with reason unknown-bucket and never seeds it', () => {
    const registryDir = tempRegistry()
    const unknown = capability('agent-desk:Capability/unknown', {
      label: 'Unknown section',
      props: { section: 'unknown', unknown: true },
    })
    const result = seedTier0Items({
      registryDir,
      sourceRepo: 'agent-desk',
      capabilities: [...sourceCapabilities(), unknown],
    })
    expect(result.createdIds).toEqual(['F-001', 'F-002', 'F-003'])
    expect(result.skipped).toEqual([
      { nodeId: 'agent-desk:Capability/unknown', reason: 'unknown-bucket' },
    ])
    const items = loadPortItems(registryDir)
    expect(items).toHaveLength(3)
    expect(items.flatMap((item) => item.sourceNodeIds)).not.toContain(
      'agent-desk:Capability/unknown',
    )
    expect(items.map((item) => item.title)).not.toContain('Unknown section')
  })

  it('does not seed target, shared, non-capability or non-tier0 nodes', () => {
    const registryDir = tempRegistry()
    const nodes: Node[] = [
      ...sourceCapabilities(),
      capability('nexuus-bot:Capability/ask', { label: 'Ask target' }),
      capability('shared:Capability/shared-thing', { label: 'Shared' }),
      capability('agent-desk:Capability/later', {
        label: 'Later',
        props: { tier: 'tier2' },
      }),
      {
        id: 'agent-desk:Screen/ask',
        repo: 'agent-desk',
        kind: 'Screen',
        label: 'Ask screen',
        props: { tier: 'tier0' },
        provenance: 'parsed',
        extractor: 'fixture',
      },
    ]
    const result = seedTier0Items({ registryDir, sourceRepo: 'agent-desk', capabilities: nodes })
    expect(result.createdIds).toEqual(['F-001', 'F-002', 'F-003'])
    expect(loadPortItems(registryDir).map((item) => item.sourceNodeIds[0])).not.toContain(
      'nexuus-bot:Capability/ask',
    )
  })

  it('seeds a capability whose tier prop is absent, with area from its label', () => {
    const registryDir = tempRegistry()
    const node = capability('agent-desk:Capability/plain', { label: 'Plain', props: {} })
    node.props = {}
    const result = seedTier0Items({
      registryDir,
      sourceRepo: 'agent-desk',
      capabilities: [node],
    })
    expect(result.createdIds).toEqual(['F-001'])
    expect(loadPortItems(registryDir)[0]).toMatchObject({ title: 'Plain', area: 'Plain' })
  })

  it('refuses coded with no current build and writes nothing', () => {
    const registryDir = tempRegistry()
    let caught: unknown
    try {
      seedTier0Items({ registryDir, sourceRepo: 'agent-desk', capabilities: null })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AtlasError)
    expect((caught as AtlasError).code).toBe(ATLAS_CODES.noBuild)
    expect(loadPortItems(registryDir)).toEqual([])
    expect(existsSync(join(registryDir, 'items'))).toBe(false)
  })

  it('refuses coded with zero source Tier 0 capabilities and writes nothing', () => {
    const registryDir = tempRegistry()
    let caught: unknown
    try {
      seedTier0Items({
        registryDir,
        sourceRepo: 'agent-desk',
        capabilities: [capability('nexuus-bot:Capability/ask', { label: 'Target only' })],
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AtlasError)
    expect((caught as AtlasError).code).toBe(ATLAS_CODES.itemSeedEmpty)
    expect(loadPortItems(registryDir)).toEqual([])
  })
})
