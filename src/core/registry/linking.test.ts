import { describe, expect, it } from 'vitest'
import { applyTier3Maps } from '../../extract/tier3.ts'
import { applyTierMaps } from '../../extract/tiers.ts'
import type { Edge, Node } from '../../shared/contracts.ts'
import { deriveAutoLinkCandidates, normalizedPortPath, tiersPresentForRepos } from './linking.ts'

const SRC = 'alpha'
const TGT = 'beta'

function node(
  id: string,
  kind: string,
  file?: string,
  props: Node['props'] = {},
  label?: string,
): Node {
  return {
    id,
    repo: id.split(':')[0] ?? SRC,
    kind,
    label: label ?? id.split('/').at(-1) ?? id,
    ...(file === undefined ? {} : { file }),
    props,
    provenance: 'parsed',
    extractor: 'test',
  }
}

function portsTo(source: string, target: string, tier: string, confidence?: number): Edge {
  return {
    id: `${source}|ports_to|${target}`,
    source,
    target,
    relation: 'ports_to',
    props: { tier },
    provenance: 'parsed',
    ...(confidence === undefined ? {} : { confidence }),
  }
}

function candidatesFor(sourceIds: string[], nodes: Node[], edges: Edge[] = []) {
  return deriveAutoLinkCandidates({ sourceNodeIds: sourceIds, nodes, edges })
}

describe('auto-link candidate ambiguity and filters (ticket #148 review)', () => {
  it('flags several source nodes claiming one target with the exact reason', () => {
    const target = node(`${TGT}:DataPoint/text`, 'DataPoint', 'src/ask.ts')
    const nodes = [
      node(`${SRC}:DataPoint/textA`, 'DataPoint', 'src/a.py'),
      node(`${SRC}:DataPoint/textB`, 'DataPoint', 'src/b.py'),
      target,
    ]
    const edges = [
      portsTo(`${SRC}:DataPoint/textA`, target.id, 'tier3'),
      portsTo(`${SRC}:DataPoint/textB`, target.id, 'tier3'),
    ]
    const candidates = candidatesFor(
      [`${SRC}:DataPoint/textA`, `${SRC}:DataPoint/textB`],
      nodes,
      edges,
    )
    expect(candidates).toHaveLength(2)
    expect(candidates.every((candidate) => candidate.ambiguous)).toBe(true)
    expect(candidates[0]?.ambiguousReason).toBe('several source nodes claim the same target')
  })

  it('flags a non-reciprocal counterpart with the exact reason', () => {
    const source = node(`${SRC}:DataPoint/text`, 'DataPoint', 'src/ask.py', {
      tier: 'tier3',
      counterpart: `${TGT}:DataPoint/text`,
    })
    const other = node(`${SRC}:DataPoint/other`, 'DataPoint', 'src/other.py')
    const target = node(`${TGT}:DataPoint/text`, 'DataPoint', 'src/ask.ts', {
      tier: 'tier3',
      counterpart: other.id,
    })
    const candidates = candidatesFor([source.id], [source, other, target])
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.ambiguous).toBe(true)
    expect(candidates[0]?.ambiguousReason).toBe(
      'the target counterpart prop names a different source node',
    )
  })

  it('never pairs same-repository, unknown, or dangling counterparts', () => {
    const sameRepo = node(`${SRC}:DataPoint/text`, 'DataPoint', 'src/ask.py', {
      counterpart: `${SRC}:DataPoint/twin`,
    })
    const twin = node(`${SRC}:DataPoint/twin`, 'DataPoint', 'src/twin.py')
    const unknown = node(`${SRC}:DataPoint/mystery`, 'DataPoint', 'src/m.py', {
      counterpart: 'unknown',
    })
    const dangling = node(`${SRC}:DataPoint/gone`, 'DataPoint', 'src/g.py', {
      counterpart: `${TGT}:DataPoint/absent`,
    })
    const candidates = candidatesFor(
      [sameRepo.id, unknown.id, dangling.id],
      [sameRepo, twin, unknown, dangling],
    )
    expect(candidates).toEqual([])
  })
})

describe('Tier 2 symbol pairing (ticket #148 review)', () => {
  function pairedFileFixture() {
    const sourceFile = node(`${SRC}:File/src/ask.py`, 'File', 'src/ask.py', {
      counterpart: `${TGT}:File/src/ask.ts`,
    })
    const targetFile = node(`${TGT}:File/src/ask.ts`, 'File', 'src/ask.ts', {
      counterpart: `${SRC}:File/src/ask.py`,
    })
    const sourceSymbol = node(
      `${SRC}:Symbol/ask_handler`,
      'Symbol',
      'src/ask.py',
      {},
      'ask_handler()',
    )
    const targetSymbol = node(
      `${TGT}:Symbol/askHandler`,
      'Symbol',
      'src/ask.ts',
      {},
      'askHandler()',
    )
    return {
      nodes: [sourceFile, targetFile, sourceSymbol, targetSymbol],
      edges: [portsTo(sourceFile.id, targetFile.id, 'tier2', 1)],
      sourceSymbol,
      targetSymbol,
    }
  }

  it('pairs a uniquely folded symbol label inside paired files', () => {
    const { nodes, edges, sourceSymbol, targetSymbol } = pairedFileFixture()
    const candidates = candidatesFor([sourceSymbol.id], nodes, edges)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.targetId).toBe(targetSymbol.id)
    expect(candidates[0]?.via).toEqual(['tier2-pairing'])
    expect(candidates[0]?.tier).toBe('tier2')
    expect(candidates[0]?.confidence).toBe(1)
    expect(candidates[0]?.ambiguous).toBe(false)
  })

  it('does not pair a generic label defined in several files', () => {
    const { nodes, edges } = pairedFileFixture()
    const secondSourceFile = node(`${SRC}:File/src/home.py`, 'File', 'src/home.py', {
      counterpart: `${TGT}:File/src/home.ts`,
    })
    const secondTargetFile = node(`${TGT}:File/src/home.ts`, 'File', 'src/home.ts', {
      counterpart: `${SRC}:File/src/home.py`,
    })
    const mainA = node(`${SRC}:Symbol/main`, 'Symbol', 'src/ask.py', {}, 'main()')
    const mainB = node(`${SRC}:Symbol/main`, 'Symbol', 'src/home.py', {}, 'main()')
    // Distinct ids: the substrate names symbols per file in these fixtures.
    const mainBNode = { ...mainB, id: `${SRC}:Symbol/home_main` }
    const targetMainA = node(`${TGT}:Symbol/main`, 'Symbol', 'src/ask.ts', {}, 'main()')
    const targetMainB = node(`${TGT}:Symbol/main`, 'Symbol', 'src/home.ts', {}, 'main()')
    const targetMainBNode = { ...targetMainB, id: `${TGT}:Symbol/home_main` }
    const allNodes = [
      ...nodes,
      secondSourceFile,
      secondTargetFile,
      mainA,
      mainBNode,
      targetMainA,
      targetMainBNode,
    ]
    const allEdges = [...edges, portsTo(secondSourceFile.id, secondTargetFile.id, 'tier2', 1)]
    const candidates = candidatesFor([mainA.id, mainBNode.id], allNodes, allEdges).filter(
      (candidate) => candidate.via.includes('tier2-pairing'),
    )
    expect(candidates).toEqual([])
  })
})

describe('path pairing fallback (ticket #177)', () => {
  it('normalizes away a leading src segment and the basename extension', () => {
    expect(normalizedPortPath('internal/platform/identifier/id.go')).toBe(
      'internal/platform/identifier/id',
    )
    expect(normalizedPortPath('src/internal/platform/identifier/id.ts')).toBe(
      'internal/platform/identifier/id',
    )
    expect(normalizedPortPath('./src/ask.py')).toBe('ask')
    expect(normalizedPortPath('src/a/index.py')).toBe('a/index')
    expect(normalizedPortPath('src/b/index.ts')).toBe('b/index')
  })

  it('pairs a rebuilt target file by normalized path when no fact covers it', () => {
    const sourceFile = node(
      `${SRC}:File/internal/platform/identifier/id.go`,
      'File',
      'internal/platform/identifier/id.go',
      {
        counterpart: 'unknown',
      },
    )
    const sourceSymbol = node(
      `${SRC}:Module/identifier_id_parseid`,
      'Module',
      'internal/platform/identifier/id.go',
      {},
      'ParseID()',
    )
    const targetJs = node(
      `${TGT}:File/src/internal/platform/identifier/id.js`,
      'File',
      'src/internal/platform/identifier/id.js',
      {
        counterpart: 'unknown',
      },
    )
    const targetTs = node(
      `${TGT}:File/src/internal/platform/identifier/id.ts`,
      'File',
      'src/internal/platform/identifier/id.ts',
      {
        counterpart: 'unknown',
      },
    )
    const candidates = candidatesFor(
      [sourceFile.id, sourceSymbol.id],
      [sourceFile, sourceSymbol, targetJs, targetTs],
    )
    expect(candidates).toHaveLength(2)
    expect(candidates.map((candidate) => candidate.targetId)).toEqual([targetJs.id, targetTs.id])
    expect(candidates.every((candidate) => candidate.via.includes('path-pairing'))).toBe(true)
    expect(candidates.every((candidate) => candidate.sourceNodeId === sourceFile.id)).toBe(true)
    expect(candidates.every((candidate) => candidate.ambiguous)).toBe(true)
    expect(candidates[0]?.ambiguousReason).toContain('several targets')
    expect(candidates.every((candidate) => candidate.confidence === undefined)).toBe(true)
    expect(candidates.every((candidate) => candidate.tier === 'tier2')).toBe(true)
  })

  it('represents a target file with no File node by its smallest node id, unambiguous', () => {
    const sourceSymbol = node(
      `${SRC}:Symbol/parse_id`,
      'Symbol',
      'internal/domain/tracking/valueobject.go',
      {},
      'ParseID()',
    )
    const targetSymbolB = node(
      `${TGT}:Symbol/b_parse`,
      'Symbol',
      'src/internal/domain/tracking/valueobject.ts',
      {},
      'parse()',
    )
    const targetModuleA = node(
      `${TGT}:Module/a_parse`,
      'Module',
      'src/internal/domain/tracking/valueobject.ts',
      {},
      'parse()',
    )
    const candidates = candidatesFor(
      [sourceSymbol.id],
      [sourceSymbol, targetSymbolB, targetModuleA],
    )
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.targetId).toBe(targetModuleA.id)
    expect(candidates[0]?.ambiguous).toBe(false)
  })

  it('does not second-guess a file a written fact already covers', () => {
    const sourceFile = node(`${SRC}:File/src/ask.py`, 'File', 'src/ask.py', {
      counterpart: `${TGT}:File/src/ask.ts`,
    })
    const targetFile = node(`${TGT}:File/src/ask.ts`, 'File', 'src/ask.ts', {
      counterpart: `${SRC}:File/src/ask.py`,
    })
    const targetJs = node(`${TGT}:File/src/ask.js`, 'File', 'src/ask.js')
    const candidates = candidatesFor(
      [sourceFile.id],
      [sourceFile, targetFile, targetJs],
      [portsTo(sourceFile.id, targetFile.id, 'tier2', 1)],
    )
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.targetId).toBe(targetFile.id)
    expect(candidates[0]?.via).not.toContain('path-pairing')
  })

  it('never pairs files in different directories by stem alone', () => {
    const source = node(`${SRC}:File/src/a/index.py`, 'File', 'src/a/index.py')
    const target = node(`${TGT}:File/src/b/index.ts`, 'File', 'src/b/index.ts')
    expect(candidatesFor([source.id], [source, target])).toEqual([])
  })
})

describe('tier presence (ticket #148 review)', () => {
  it('counts a Preference-only repository as having Tier 1 available', () => {
    const preference = node(`${SRC}:Preference/theme`, 'Preference', 'src/theme.py')
    const file = node(`${SRC}:File/src/theme.py`, 'File', 'src/theme.py')
    expect(tiersPresentForRepos([preference, file], new Set([SRC]))).toEqual(['tier1'])
  })
})

describe('real extractor output through the linking helper (ticket #148 review)', () => {
  it('reads Tier 0 ports_to confidence 1 from applyTierMaps output', () => {
    const sourceScreen = node(`${SRC}:Screen/ask`, 'Screen', 'src/nav.json', {
      href: '/ask',
      label: 'Ask',
    })
    const targetScreen = node(`${TGT}:Screen/ask`, 'Screen', 'src/views.ts', {
      href: '/ask',
    })
    const out = applyTierMaps({
      nodes: [sourceScreen, targetScreen],
      edges: [],
      sourceRepo: SRC,
      targetRepo: TGT,
    })
    const edge = out.edges.find((candidate) => candidate.relation === 'ports_to')
    expect(edge?.confidence).toBe(1)
    const candidates = candidatesFor([`${SRC}:Capability/ask`], out.nodes, out.edges)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.targetId).toBe(`${TGT}:Capability/ask`)
    expect(candidates[0]?.confidence).toBe(1)
    expect(candidates[0]?.tier).toBe('tier0')
  })

  it('pairs files by path then unique stem in applyTierMaps, with confidence 1', () => {
    const exact = node(`${SRC}:File/src/util.py`, 'File', 'src/util.py')
    const exactTarget = node(`${TGT}:File/src/util.py`, 'File', 'src/util.py')
    const stemSource = node(`${SRC}:File/src/ask.py`, 'File', 'src/ask.py')
    const stemTarget = node(`${TGT}:File/lib/ask.ts`, 'File', 'lib/ask.ts')
    const dupA = node(`${SRC}:File/src/a/index.py`, 'File', 'src/a/index.py')
    const dupB = node(`${SRC}:File/src/b/index.py`, 'File', 'src/b/index.py')
    const dupTarget = node(`${TGT}:File/src/index.ts`, 'File', 'src/index.ts')
    const out = applyTierMaps({
      nodes: [exact, exactTarget, stemSource, stemTarget, dupA, dupB, dupTarget],
      edges: [],
      sourceRepo: SRC,
      targetRepo: TGT,
    })
    const byId = new Map(out.nodes.map((entry) => [entry.id, entry]))
    expect(byId.get(exact.id)?.props.counterpart).toBe(exactTarget.id)
    expect(byId.get(stemSource.id)?.props.counterpart).toBe(stemTarget.id)
    expect(byId.get(dupA.id)?.props.counterpart).toBe('unknown')
    expect(byId.get(dupB.id)?.props.counterpart).toBe('unknown')
    const fileEdges = out.edges.filter(
      (candidate) => candidate.relation === 'ports_to' && candidate.props.tier === 'tier2',
    )
    expect(fileEdges).toHaveLength(2)
    expect(fileEdges.every((candidate) => candidate.confidence === 1)).toBe(true)
    expect(out.summary.tier2FilePairs).toBe(2)
  })

  it('reads Tier 3 ports_to confidence 1 from applyTier3Maps output', () => {
    const python = [
      'def fetch_inbox(raw, user_id):',
      '    title = clean(raw)',
      '    user_id = user_id.strip()',
      '    return title',
      '',
    ].join('\r\n')
    const typescript = [
      'export function fetchInbox(raw: string, userId: string) {',
      '  const title = clean(raw);',
      '  const trimmed = userId.trim();',
      '  return title;',
      '}',
      '',
    ].join('\n')
    const out = applyTier3Maps({
      nodes: [
        node(`${SRC}:Symbol/fetch_inbox`, 'Symbol', 'src/feed.py', {}, 'fetch_inbox()'),
        node(`${TGT}:Symbol/fetchInbox`, 'Symbol', 'src/feed.ts', {}, 'fetchInbox()'),
      ],
      edges: [],
      sourceRepo: SRC,
      targetRepo: TGT,
      sources: new Map([
        [`${SRC}:src/feed.py`, python],
        [`${TGT}:src/feed.ts`, typescript],
      ]),
    })
    const edges = out.edges.filter((candidate) => candidate.relation === 'ports_to')
    expect(edges.length).toBeGreaterThan(0)
    expect(edges.every((candidate) => candidate.confidence === 1)).toBe(true)
    const candidates = candidatesFor([`${SRC}:DataPoint/fetch_inbox__raw`], out.nodes, out.edges)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.confidence).toBe(1)
    expect(candidates[0]?.tier).toBe('tier3')
  })
})
