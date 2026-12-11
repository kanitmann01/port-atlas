import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { nodeSchema } from '../../shared/contracts.ts'
import { parseNodeId } from '../../shared/ids.ts'
import {
  importProvenance,
  mapRawGraph,
  parseRawGraph,
  type RawGraph,
  sanitizeRelation,
} from './map.ts'

const REPOS = ['agent-desk', 'nexuus-bot']

function raw(value: unknown): RawGraph {
  return parseRawGraph(value, 'test')
}

function map(value: unknown, repos: string[] = REPOS) {
  return mapRawGraph(raw(value), { repos, extractor: 'graphify' })
}

describe('parseRawGraph', () => {
  it('reads edges and networkx links, refusing anything else', () => {
    const graph = raw({
      nodes: [{ id: 'a' }],
      edges: [{ source: 'a', target: 'a' }],
      links: [{ source: 'a', target: 'a' }],
    })
    expect(graph.edges).toHaveLength(2)
    expect(() => raw({ nodes: 'nope' })).toThrow(AtlasError)
    let caught: unknown
    try {
      raw({ nodes: [{ id: '' }] })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AtlasError)
    expect((caught as AtlasError).code).toBe(ATLAS_CODES.graphInvalid)
  })
})

describe('sanitizeRelation', () => {
  it.each([
    ['calls', 'calls'],
    ['imports_from', 'imports_from'],
    ['Has Space', 'has_space'],
    ['2fa', 'rel_2fa'],
    ['--', 'references'],
  ])('turns %s into %s', (input, expected) => {
    expect(sanitizeRelation(input)).toBe(expected)
  })
})

describe('importProvenance', () => {
  // The rule from the graphify docs and the real graphify-out/graph.json: the
  // AST pass stamps `_origin: "ast"` on every record it reads from code, and
  // edges carry a documented confidence of EXTRACTED, INFERRED or AMBIGUOUS.
  it.each([
    ['a node the AST pass produced', { _origin: 'ast', label: 'login()' }, 'node', 'parsed'],
    ['a node with no origin', { label: 'some idea' }, 'node', 'proposed'],
    ['a node a model wrote', { _origin: 'llm', label: 'summary' }, 'node', 'proposed'],
    [
      'a rationale the AST pass read from a docstring',
      { _origin: 'ast', file_type: 'rationale' },
      'node',
      'parsed',
    ],
    ['a concept a model extracted', { file_type: 'concept' }, 'node', 'proposed'],
    [
      'an extracted edge from the AST pass',
      { _origin: 'ast', confidence: 'EXTRACTED' },
      'edge',
      'parsed',
    ],
    ['an inferred edge', { _origin: 'ast', confidence: 'INFERRED' }, 'edge', 'proposed'],
    ['an ambiguous edge', { _origin: 'ast', confidence: 'AMBIGUOUS' }, 'edge', 'proposed'],
    [
      'an inferred edge in lower case',
      { _origin: 'ast', confidence: 'inferred' },
      'edge',
      'proposed',
    ],
    ['an edge from the AST pass with no confidence', { _origin: 'ast' }, 'edge', 'parsed'],
    ['an extracted edge with no origin', { confidence: 'EXTRACTED' }, 'edge', 'proposed'],
    ['an edge with no attributes at all', {}, 'edge', 'proposed'],
  ])('reads %s as %s', (_name, record, recordType, expected) => {
    expect(importProvenance(record, recordType)).toBe(expected)
  })
})

describe('mapRawGraph', () => {
  it('keeps the same local id in two repositories as two nodes', () => {
    const mapped = map({
      nodes: [
        { id: 'agent-desk::auth_login', repo: 'agent-desk', label: 'login()', _callable: true },
        { id: 'nexuus-bot::auth_login', repo: 'nexuus-bot', label: 'login()', _callable: true },
      ],
    })
    expect(mapped.nodes.map((node) => node.id)).toEqual([
      'agent-desk:Symbol/auth_login',
      'nexuus-bot:Symbol/auth_login',
    ])
    expect(mapped.nodes.map((node) => node.repo)).toEqual(['agent-desk', 'nexuus-bot'])
  })

  it('maps file nodes, symbols and their line numbers', () => {
    const mapped = map(
      {
        nodes: [
          {
            id: 'shared::src_app_py',
            repo: 'shared',
            label: 'app.py',
            source_file: 'src/app.py',
            source_location: 'L1',
          },
          {
            id: 'shared::src_app_hello',
            repo: 'shared',
            label: 'hello()',
            source_file: 'src/app.py',
            source_location: 'L12',
            _callable: true,
          },
          { id: 'shared::json', repo: 'shared', label: 'json' },
        ],
      },
      ['shared'],
    )
    expect(mapped.nodes).toEqual([
      expect.objectContaining({
        id: 'shared:File/src/app.py',
        kind: 'File',
        file: 'src/app.py',
        line: 1,
      }),
      expect.objectContaining({
        id: 'shared:Module/json',
        kind: 'Module',
        label: 'json',
        props: { repo: 'shared' },
      }),
      expect.objectContaining({
        id: 'shared:Symbol/src_app_hello',
        kind: 'Symbol',
        file: 'src/app.py',
        line: 12,
      }),
    ])
  })

  it('sanitises ids the grammar cannot carry and skips untagged nodes', () => {
    const mapped = map(
      {
        nodes: [
          { id: 'shared::my symbol', repo: 'shared', label: 'my symbol' },
          { id: 'other::thing', repo: 'other', label: 'thing' },
        ],
      },
      ['shared'],
    )
    expect(mapped.nodes.map((node) => node.id)).toEqual(['shared:Module/my_symbol'])
    expect(mapped.skippedNodes).toBe(1)
  })

  it('keys File nodes by their path, so two files with one stem stay two nodes', () => {
    const mapped = map(
      {
        nodes: [
          { id: 'shared::index', repo: 'shared', label: 'index.ts', source_file: 'src/index.ts' },
          {
            id: 'shared::index_css',
            repo: 'shared',
            label: 'index.css',
            source_file: 'src/index.css',
          },
        ],
      },
      ['shared'],
    )
    expect(mapped.nodes.map((node) => node.id)).toEqual([
      'shared:File/src/index.css',
      'shared:File/src/index.ts',
    ])
    expect(mapped.skippedNodes).toBe(0)
    expect(mapped.fileNodesWithoutPath).toBe(0)
  })

  it('replaces whitespace in a File key, which the id grammar cannot carry', () => {
    const mapped = map(
      {
        nodes: [
          {
            id: 'shared::my_file',
            repo: 'shared',
            label: 'my file.ts',
            source_file: 'src/my file.ts',
          },
        ],
      },
      ['shared'],
    )
    expect(mapped.nodes.map((node) => node.id)).toEqual(['shared:File/src/my_file.ts'])
  })

  it('falls back to the tool key for a File node with a blank path and counts it', () => {
    const mapped = map(
      { nodes: [{ id: 'shared::mystery', repo: 'shared', label: ' ', source_file: ' ' }] },
      ['shared'],
    )
    expect(mapped.nodes.map((node) => node.id)).toEqual(['shared:File/mystery'])
    expect(mapped.fileNodesWithoutPath).toBe(1)
  })

  it('skips a tag the shared repository grammar does not allow', () => {
    const mapped = map({ nodes: [{ id: 'weird tag::x', repo: 'weird tag', label: 'x' }] }, [
      'weird tag',
    ])
    expect(mapped.nodes).toEqual([])
    expect(mapped.skippedNodes).toBe(1)
  })

  it('keeps the first node when two raw ids clean up to the same id', () => {
    const mapped = map(
      {
        nodes: [
          { id: 'shared::a b', repo: 'shared', label: 'first' },
          { id: 'shared::a_b', repo: 'shared', label: 'second' },
        ],
      },
      ['shared'],
    )
    expect(mapped.nodes.map((node) => node.label)).toEqual(['first'])
    expect(mapped.skippedNodes).toBe(1)
  })

  it('drops edges with an unmapped endpoint and dedupes parallel edges', () => {
    const mapped = map(
      {
        nodes: [
          { id: 'shared::a', repo: 'shared', label: 'a', _callable: true },
          { id: 'shared::b', repo: 'shared', label: 'b', _callable: true },
        ],
        edges: [
          { source: 'shared::a', target: 'shared::b', relation: 'calls' },
          { source: 'shared::a', target: 'shared::b', relation: 'calls' },
          { source: 'shared::a', target: 'shared::missing', relation: 'calls' },
        ],
      },
      ['shared'],
    )
    expect(mapped.edges.map((edge) => edge.id)).toEqual(['shared:Symbol/a|calls|shared:Symbol/b'])
    expect(mapped.droppedEdges).toBe(1)
  })

  it('maps confidence to provenance and keeps the tool relation when renamed', () => {
    const mapped = map(
      {
        nodes: [
          { id: 'shared::a', repo: 'shared', label: 'a', _callable: true },
          { id: 'shared::b', repo: 'shared', label: 'b', _callable: true },
        ],
        edges: [
          {
            source: 'shared::a',
            target: 'shared::b',
            relation: 'Calls',
            confidence: 'INFERRED',
            source_file: 'a.py',
          },
        ],
      },
      ['shared'],
    )
    expect(mapped.edges[0]).toMatchObject({
      relation: 'calls',
      provenance: 'proposed',
      props: { confidence: 'INFERRED', toolRelation: 'Calls' },
      evidence: ['a.py'],
    })
  })

  /**
   * The fixture was sampled by copying four files out of the two real
   * repositories (read-only), running graphify extract --code-only on each
   * copy and merging the two graphs: agent-desk's
   * src/nexuusbot/calendar/{core,ics}.py and nexuus-bot's
   * src/shared/{canonical-json,loopback}.ts.
   */
  it('maps a golden merged graph sampled from both real repositories', () => {
    const fixture = join(import.meta.dirname, '__fixtures__', 'golden-merged.json')
    const mapped = mapRawGraph(parseRawGraph(JSON.parse(readFileSync(fixture, 'utf8')), fixture), {
      repos: REPOS,
      extractor: 'graphify',
    })

    expect(mapped).toMatchObject({
      droppedEdges: 0,
      skippedNodes: 0,
      fileNodesWithoutPath: 0,
    })
    expect(mapped.nodes).toHaveLength(59)
    expect(mapped.edges).toHaveLength(95)
    for (const node of mapped.nodes) {
      expect(nodeSchema.safeParse(node).success).toBe(true)
      expect(parseNodeId(node.id)?.repo).toBe(node.repo)
      expect(node.extractor).toBe('graphify')
      expect(node.provenance).toBe('parsed')
    }
    const ids = new Set(mapped.nodes.map((node) => node.id))
    for (const edge of mapped.edges) {
      expect(ids.has(edge.source)).toBe(true)
      expect(ids.has(edge.target)).toBe(true)
    }
    expect(mapped.nodes.filter((node) => node.repo === 'agent-desk').length).toBe(43)
    expect(mapped.nodes.filter((node) => node.repo === 'nexuus-bot').length).toBe(16)
    expect(
      mapped.nodes.find((node) => node.id === 'agent-desk:File/src/nexuusbot/calendar/core.py'),
    ).toMatchObject({
      kind: 'File',
      label: 'core.py',
      file: 'src/nexuusbot/calendar/core.py',
      line: 1,
    })
    expect(
      mapped.nodes.find(
        (node) => node.id === 'agent-desk:Symbol/src_nexuusbot_calendar_core_calendarunreadable',
      ),
    ).toMatchObject({
      kind: 'Symbol',
      label: 'CalendarUnreadable',
      file: 'src/nexuusbot/calendar/core.py',
      line: 22,
    })
    expect(
      mapped.nodes.find((node) => node.id === 'nexuus-bot:File/src/shared/loopback.ts'),
    ).toMatchObject({ kind: 'File', file: 'src/shared/loopback.ts' })
  })
})
