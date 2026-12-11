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
  it('counts hyperedges so an import can report them', () => {
    const graph = raw({ nodes: [], hyperedges: [{ id: 'h', nodes: ['a', 'b'], relation: 'form' }] })
    expect(graph.hyperedges).toHaveLength(1)
    expect(raw({ nodes: [] }).hyperedges).toHaveLength(0)
  })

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
  const cases: Array<
    [name: string, expected: string, record: Record<string, unknown>, recordType: 'node' | 'edge']
  > = [
    ['a node the AST pass produced', 'parsed', { _origin: 'ast', label: 'login()' }, 'node'],
    ['a node with no origin', 'proposed', { label: 'some idea' }, 'node'],
    ['a node a model wrote', 'proposed', { _origin: 'llm', label: 'summary' }, 'node'],
    [
      'a rationale the AST pass read from a docstring',
      'parsed',
      { _origin: 'ast', file_type: 'rationale' },
      'node',
    ],
    ['a concept a model extracted', 'proposed', { file_type: 'concept' }, 'node'],
    [
      'an extracted edge from the AST pass',
      'parsed',
      { _origin: 'ast', confidence: 'EXTRACTED' },
      'edge',
    ],
    ['an inferred edge', 'proposed', { _origin: 'ast', confidence: 'INFERRED' }, 'edge'],
    ['an ambiguous edge', 'proposed', { _origin: 'ast', confidence: 'AMBIGUOUS' }, 'edge'],
    [
      'an inferred edge in lower case',
      'proposed',
      { _origin: 'ast', confidence: 'inferred' },
      'edge',
    ],
    ['an edge from the AST pass with no confidence', 'parsed', { _origin: 'ast' }, 'edge'],
    ['an extracted edge with no origin', 'proposed', { confidence: 'EXTRACTED' }, 'edge'],
    ['an edge with no attributes at all', 'proposed', {}, 'edge'],
  ]
  it.each(cases)('%s reads as %s', (_name, expected, record, recordType) => {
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

  it('remaps an edge to the kept node when two raw ids clean up to one', () => {
    const mapped = map(
      {
        nodes: [
          { id: 'agent-desk::a b', repo: 'agent-desk', label: 'first' },
          { id: 'agent-desk::a_b', repo: 'agent-desk', label: 'second' },
        ],
        edges: [{ source: 'agent-desk::a_b', target: 'agent-desk::a b', relation: 'references' }],
      },
      ['agent-desk'],
    )
    expect(mapped.skippedNodes).toBe(1)
    expect(mapped.droppedEdges).toBe(0)
    expect(mapped.edges).toHaveLength(1)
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

describe('mapRawGraph for an import', () => {
  const OPTS = { repos: REPOS, extractor: 'graphify-import', importRepo: 'agent-desk' }

  function mapImport(value: unknown) {
    return mapRawGraph(raw(value), OPTS)
  }

  const GRAPH = {
    nodes: [
      {
        id: 'app_py',
        label: 'app.py',
        source_file: 'src/app.py',
        source_location: 'L1',
        _origin: 'ast',
        community: 3,
        community_name: 'Server App Core',
      },
      {
        id: 'app_py_hello',
        label: 'hello()',
        source_file: 'src/app.py',
        source_location: 'L2',
        _callable: true,
        _origin: 'ast',
      },
      { id: 'idea_1', label: 'A design idea', file_type: 'concept' },
      {
        id: 'why_1',
        label: 'Because it keeps one writer',
        file_type: 'rationale',
        _origin: 'ast',
        source_file: 'src/app.py',
      },
      { id: 'doc_1', label: 'The README', file_type: 'document', source_file: 'README.md' },
      { id: 'page_1', label: 'The entry page', file_type: 'code', source_file: 'index.html' },
    ],
    edges: [
      {
        source: 'app_py',
        target: 'app_py_hello',
        relation: 'contains',
        confidence: 'EXTRACTED',
        _origin: 'ast',
      },
      {
        source: 'app_py',
        target: 'idea_1',
        relation: 'references',
        confidence: 'INFERRED',
        _origin: 'ast',
      },
      { source: 'idea_1', target: 'doc_1', relation: 'documented_in', confidence: 'EXTRACTED' },
    ],
  }

  it('tags every node with the imported repository through the same mapping', () => {
    const mapped = mapImport(GRAPH)
    expect(mapped.nodes.map((node) => node.id)).toEqual([
      'agent-desk:Concept/idea_1',
      'agent-desk:Doc/doc_1',
      'agent-desk:File/src/app.py',
      'agent-desk:Module/page_1',
      'agent-desk:Module/why_1',
      'agent-desk:Symbol/app_py_hello',
    ])
    expect(mapped.nodes.every((node) => node.repo === 'agent-desk')).toBe(true)
    expect(mapped.nodes.every((node) => node.extractor === 'graphify-import')).toBe(true)
    expect(mapped.skippedNodes).toBe(0)
  })

  it('keeps parsed code facts and proposes model-produced records', () => {
    const mapped = mapImport(GRAPH)
    const byId = new Map(mapped.nodes.map((node) => [node.id, node]))
    expect(byId.get('agent-desk:File/src/app.py')).toMatchObject({
      kind: 'File',
      provenance: 'parsed',
      file: 'src/app.py',
      line: 1,
      props: { community: 3, community_name: 'Server App Core', _origin: 'ast' },
    })
    expect(byId.get('agent-desk:Symbol/app_py_hello')?.provenance).toBe('parsed')
    // Read from a docstring by the AST pass: still a code fact.
    expect(byId.get('agent-desk:Module/why_1')?.provenance).toBe('parsed')
    expect(byId.get('agent-desk:Concept/idea_1')?.provenance).toBe('proposed')
    expect(byId.get('agent-desk:Doc/doc_1')?.provenance).toBe('proposed')
    // A model-written description of a code file keeps a structural kind.
    expect(byId.get('agent-desk:Module/page_1')?.provenance).toBe('proposed')
    // Nothing model-produced masquerades as a feature kind.
    const featureKinds = ['Screen', 'Panel', 'Tile', 'Overlay', 'Action', 'Flow', 'FlowStep']
    for (const node of mapped.nodes.filter((entry) => entry.provenance === 'proposed')) {
      expect(featureKinds).not.toContain(node.kind)
    }
    expect(mapped.edges.map((edge) => [edge.id, edge.provenance])).toEqual([
      ['agent-desk:Concept/idea_1|documented_in|agent-desk:Doc/doc_1', 'proposed'],
      ['agent-desk:File/src/app.py|contains|agent-desk:Symbol/app_py_hello', 'parsed'],
      ['agent-desk:File/src/app.py|references|agent-desk:Concept/idea_1', 'proposed'],
    ])
  })

  it('records an edge whose endpoint is not in the import instead of dropping it silently', () => {
    const mapped = mapImport({
      nodes: [{ id: 'a', label: 'a()', _callable: true, _origin: 'ast' }],
      edges: [
        { source: 'a', target: 'gone', relation: 'calls', confidence: 'EXTRACTED', _origin: 'ast' },
      ],
    })
    expect(mapped.droppedEdges).toBe(1)
    expect(mapped.dropped).toEqual([
      { source: 'a', target: 'gone', relation: 'calls', missing: ['gone'] },
    ])
  })

  it('records every node the file itself tags with another repository', () => {
    const foreign = Array.from({ length: 12 }, (_, index) => ({
      id: `nexuus-bot::n${index}`,
      repo: 'nexuus-bot',
      label: `n${index}`,
    }))
    const mapped = mapImport({ nodes: [...foreign, { id: 'plain', label: 'plain' }] })
    expect(mapped.foreignTags).toHaveLength(12)
    expect(mapped.foreignTags[0]).toEqual({ id: 'nexuus-bot::n0', tag: 'nexuus-bot' })
  })

  it('keeps the parsed record when two raw records collide', () => {
    const mapped = mapImport({
      nodes: [
        { id: 'x', label: 'x.py', source_file: 'x.py', file_type: 'code' },
        { id: 'x', label: 'x.py', source_file: 'x.py', _origin: 'ast' },
      ],
      edges: [
        { source: 'x', target: 'x', relation: 'references' },
        {
          source: 'x',
          target: 'x',
          relation: 'references',
          confidence: 'EXTRACTED',
          _origin: 'ast',
        },
      ],
    })
    expect(mapped.nodes).toHaveLength(1)
    expect(mapped.nodes[0]).toMatchObject({ id: 'agent-desk:File/x.py', provenance: 'parsed' })
    expect(mapped.skippedNodes).toBe(1)
    expect(mapped.edges).toHaveLength(1)
    expect(mapped.edges[0]?.provenance).toBe('parsed')
    expect(mapped.skippedEdges).toBe(1)
  })

  it('maps a trimmed sample of the real graphify artifact', () => {
    const fixture = join(import.meta.dirname, '__fixtures__', 'import-rich.json')
    const file = JSON.parse(readFileSync(fixture, 'utf8')) as unknown
    const rawGraph = parseRawGraph(file, fixture)
    const mapped = mapRawGraph(rawGraph, {
      repos: REPOS,
      extractor: 'graphify-import',
      importRepo: 'agent-desk',
    })

    expect(rawGraph.hyperedges).toHaveLength(2)
    expect(mapped).toMatchObject({ droppedEdges: 0, skippedNodes: 0 })
    expect(mapped.nodes).toHaveLength(16)
    expect(mapped.edges).toHaveLength(10)
    expect(mapped.nodes.filter((node) => node.provenance === 'parsed')).toHaveLength(6)
    expect(mapped.nodes.filter((node) => node.provenance === 'proposed')).toHaveLength(10)
    expect(mapped.edges.filter((edge) => edge.provenance === 'parsed')).toHaveLength(2)
    expect(mapped.edges.filter((edge) => edge.provenance === 'proposed')).toHaveLength(8)

    const byId = new Map(mapped.nodes.map((node) => [node.id, node]))
    // The AST pass produced it: a code fact.
    expect(
      byId.get('agent-desk:Symbol/frontend_src_components_modalsheet_modalsheetprops'),
    ).toMatchObject({
      provenance: 'parsed',
      file: 'frontend/src/components/ModalSheet.tsx',
    })
    // A rationale read from a docstring by the AST pass is still a code fact.
    expect(
      byId.get('agent-desk:Module/src_nexuusbot_marketplace_api_rationale_1')?.provenance,
    ).toBe('parsed')
    // Model-produced records say what they are.
    expect(byId.get('agent-desk:Concept/design_coforge_theme')).toMatchObject({
      provenance: 'proposed',
    })
    expect(byId.get('agent-desk:Doc/design')).toMatchObject({ provenance: 'proposed' })
    expect(byId.get('agent-desk:Image/docs_readme_dashboard_ui')).toMatchObject({
      provenance: 'proposed',
    })
    expect(
      byId.get('agent-desk:Rationale/docs_readme_marketplace_declared_permissions'),
    ).toMatchObject({ provenance: 'proposed' })
    expect(byId.get('agent-desk:Concept/collections')).toMatchObject({ provenance: 'proposed' })
    for (const node of mapped.nodes) {
      expect(node.repo).toBe('agent-desk')
      expect(nodeSchema.safeParse(node).success).toBe(true)
    }
  })
})
