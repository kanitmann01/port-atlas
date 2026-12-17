import { describe, expect, it } from 'vitest'
import { ownerInapplicabilityGateRecord } from '../testing/inapplicability-fixture.ts'
import {
  buildMetadataSchema,
  edgeSchema,
  MAX_TIMEOUT_MS,
  nodeSchema,
  portItemSchema,
  proofRecordSchema,
  proofRecordWriteSchema,
  ticketFactsSchema,
} from './contracts.ts'
import {
  KNOWN_NODE_KINDS,
  KNOWN_RELATIONS,
  nodeKindSchema,
  relationSchema,
  STATUS_CATEGORIES,
  STATUSES,
  statusSchema,
} from './vocab.ts'

const ISO = '2026-12-10T09:30:00.000Z'

const validNode = {
  id: 'nexuus-bot:IpcChannel/ask:start',
  repo: 'nexuus-bot',
  kind: 'IpcChannel',
  label: 'ask:start',
  file: 'src/shared/ipc-channels.ts',
  line: 24,
  props: { direction: 'invoke' },
  provenance: 'parsed',
  extractor: 'ipc-registry',
}

describe('nodeSchema', () => {
  it('accepts a structural node', () => {
    expect(nodeSchema.parse(validNode)).toMatchObject({
      id: 'nexuus-bot:IpcChannel/ask:start',
      repo: 'nexuus-bot',
      kind: 'IpcChannel',
      line: 24,
    })
  })

  it('accepts a shared evidence node', () => {
    const node = {
      ...validNode,
      id: 'shared:Decision/adr-012',
      repo: 'shared',
      kind: 'Decision',
      label: 'Local data only',
      file: undefined,
      line: undefined,
    }
    expect(nodeSchema.parse(node).repo).toBe('shared')
  })

  it.each([
    ['an item id', { ...validNode, id: 'F-012' }],
    ['a repo that disagrees with the id', { ...validNode, repo: 'agent-desk' }],
    ['a kind that is not an identifier', { ...validNode, kind: 'not a kind' }],
    ['an unknown provenance', { ...validNode, provenance: 'guessed' }],
    ['a prop that is not JSON', { ...validNode, props: { handler: () => 1 } }],
    ['a zero line number', { ...validNode, line: 0 }],
    ['an empty extractor', { ...validNode, extractor: '' }],
  ])('rejects %s', (_name, value) => {
    expect(nodeSchema.safeParse(value).success).toBe(false)
  })
})

describe('edgeSchema', () => {
  const validEdge = {
    id: 'nexuus-bot:IpcChannel/ask:start|handles|nexuus-bot:Route/ask',
    source: 'nexuus-bot:IpcChannel/ask:start',
    target: 'nexuus-bot:Route/ask',
    relation: 'handles',
    props: {},
    provenance: 'proposed',
    confidence: 0.72,
    evidence: ['src/main/ask/ask-ipc.ts'],
  }

  it('accepts a proposed edge with confidence and evidence', () => {
    expect(edgeSchema.parse(validEdge)).toMatchObject({ relation: 'handles', confidence: 0.72 })
  })

  it('accepts an item as a ports_to target', () => {
    const edge = { ...validEdge, relation: 'ports_to', target: 'F-012', confidence: undefined }
    expect(edgeSchema.parse(edge).target).toBe('F-012')
  })

  it.each([
    ['a malformed source', { ...validEdge, source: 'nope' }],
    ['a relation with capitals', { ...validEdge, relation: 'Handles' }],
    ['confidence above one', { ...validEdge, confidence: 1.5 }],
    ['empty evidence text', { ...validEdge, evidence: [''] }],
    ['a missing props object', { ...validEdge, props: undefined }],
  ])('rejects %s', (_name, value) => {
    expect(edgeSchema.safeParse(value).success).toBe(false)
  })
})

describe('buildMetadataSchema', () => {
  it('accepts one repo snapshot', () => {
    const meta = {
      builtAt: ISO,
      substrate: 'graphify-ts',
      repos: { 'agent-desk': { commit: 'a1b2c3d', exportedAt: ISO } },
    }
    expect(buildMetadataSchema.parse(meta).repos['agent-desk']?.commit).toBe('a1b2c3d')
  })

  it('accepts a substrate version and a per-repo outcome', () => {
    const meta = {
      builtAt: ISO,
      substrate: 'graphify',
      substrateVersion: '0.9.63',
      repos: { 'nexuus-bot': { commit: 'a1b2c3d', exportedAt: ISO, outcome: 'built' } },
    }
    const parsed = buildMetadataSchema.parse(meta)
    expect(parsed.substrateVersion).toBe('0.9.63')
    expect(parsed.repos['nexuus-bot']?.outcome).toBe('built')
  })

  it('accepts no repo snapshots', () => {
    const meta = { builtAt: ISO, substrate: 'graphify', repos: {} }
    expect(buildMetadataSchema.parse(meta).substrate).toBe('graphify')
  })

  it('accepts an import record per repository', () => {
    const meta = {
      builtAt: ISO,
      substrate: 'graphify',
      repos: {},
      imports: [
        {
          repository: 'agent-desk',
          path: '../agent-desk/graphify-out/graph.json',
          sha256: 'a'.repeat(64),
          commit: '9ac561b8c099c6d446dc04a40004b7e5fb50908b',
        },
      ],
    }
    expect(buildMetadataSchema.parse(meta).imports?.[0]).toMatchObject({
      repository: 'agent-desk',
      commit: '9ac561b8c099c6d446dc04a40004b7e5fb50908b',
    })
  })

  it.each([
    ['a short sha', { sha256: 'abc' }],
    ['an upper-case sha', { sha256: 'A'.repeat(64) }],
    ['an empty commit', { commit: '' }],
    ['an empty path', { path: '' }],
  ])('rejects an import with %s', (_name, patch) => {
    const meta = {
      builtAt: ISO,
      substrate: 'graphify',
      repos: {},
      imports: [
        {
          repository: 'agent-desk',
          path: 'graph.json',
          sha256: 'a'.repeat(64),
          commit: '9ac561b',
          ...patch,
        },
      ],
    }
    expect(buildMetadataSchema.safeParse(meta).success).toBe(false)
  })

  it.each([
    ['an unknown substrate', { builtAt: ISO, substrate: 'graphify-py', repos: {} }],
    ['a non-ISO builtAt', { builtAt: 'yesterday', substrate: 'graphify', repos: {} }],
    [
      'an empty commit',
      {
        builtAt: ISO,
        substrate: 'graphify',
        repos: { 'nexuus-bot': { commit: '', exportedAt: ISO } },
      },
    ],
    [
      'a failed outcome',
      {
        builtAt: ISO,
        substrate: 'graphify',
        repos: { 'agent-desk': { commit: 'a', exportedAt: ISO, outcome: 'failed' } },
      },
    ],
  ])('rejects %s', (_name, value) => {
    expect(buildMetadataSchema.safeParse(value).success).toBe(false)
  })
})

const validItem = {
  schemaVersion: 1,
  id: 'F-012',
  title: 'Ask flow',
  area: 'Ask',
  parentId: 'F-001',
  parity: 'partial',
  reviewedAt: ISO,
  sourceNodeIds: ['agent-desk:Route/api/ask'],
  links: [
    {
      targetId: 'nexuus-bot:IpcChannel/ask:start',
      parity: 'partial',
      provenance: 'confirmed',
      confidence: 0.9,
      confirmedAt: ISO,
      confirmedBy: 'Dana',
    },
  ],
  tickets: [{ number: 260, kind: 'pr' }],
  decisionRefs: ['shared:Decision/adr-012'],
  statusOverride: { status: 'planned', reason: 'waiting on the provider', by: 'Dana', at: ISO },
  proof: {
    behaviourChecks: [
      { kind: 'unit', name: 'ask returns an answer', result: 'passed', evidence: 'pr-260 output' },
      {
        kind: 'manual-scenario',
        name: 'owner tried ask',
        result: 'passed',
        evidence: 'manual record 2026-12-10',
      },
    ],
    tiers: [
      {
        tier: 'tier0',
        outcome: 'matched',
        sourcePointer: 'agent-desk:Capability/ask',
        targetPointer: 'nexuus-bot:Capability/ask',
      },
      {
        tier: 'tier1',
        outcome: 'excepted',
        sourcePointer: 'agent-desk:Route/api/ask',
        targetPointer: 'nexuus-bot:Route/ask',
      },
      {
        tier: 'tier2',
        outcome: 'missing',
        sourcePointer: 'agent-desk:Symbol/ask_handler',
      },
      {
        tier: 'tier3',
        outcome: 'matched',
        sourcePointer: 'agent-desk:Statement/ask_prompt',
        targetPointer: 'nexuus-bot:Statement/ask_prompt',
      },
    ],
    exceptions: [
      {
        tier: 'tier1',
        sourceBehaviour: 'the old flow waits for the provider',
        targetDifference: 'the new flow reads a local cache first',
        reason: 'offline use',
        approver: 'Dana',
      },
    ],
    leanness: {
      singleUseHelpers: ['ask-cache-helper'],
      productionLoc: 120,
      testLoc: 80,
      breachApprover: 'Dana',
    },
    ownerConfirmation: { by: 'Dana', at: ISO },
  },
  checklistItemIds: ['check-001'],
}

describe('portItemSchema', () => {
  it('accepts a fully populated item', () => {
    expect(portItemSchema.parse(validItem)).toMatchObject({
      id: 'F-012',
      tickets: [{ number: 260 }],
    })
  })

  it('does not carry free-text verification into an item', () => {
    const item = {
      ...validItem,
      proof: undefined,
      verification: { evidence: ['a note'], by: 'Dana', at: ISO },
    }
    const parsed = portItemSchema.parse(item) as Record<string, unknown>
    expect(parsed.proof).toBeUndefined()
    expect(parsed).not.toHaveProperty('verification')
  })

  it('accepts a minimal item', () => {
    const item = {
      schemaVersion: 1,
      id: 'F-100',
      title: 'Settings',
      area: 'Settings',
      parity: 'none',
      sourceNodeIds: [],
      links: [],
      tickets: [],
    }
    expect(portItemSchema.parse(item).parentId).toBeUndefined()
  })

  it.each([
    ['the wrong schema version', { ...validItem, schemaVersion: 2 }],
    ['a short item id', { ...validItem, id: 'F-12' }],
    ['an unknown parity', { ...validItem, parity: 'done' }],
    [
      'a malformed link target',
      { ...validItem, links: [{ ...validItem.links[0], targetId: 'nope' }] },
    ],
    [
      'a behaviour check without evidence',
      {
        ...validItem,
        proof: {
          ...validItem.proof,
          behaviourChecks: [{ kind: 'unit', name: 'x', result: 'passed', evidence: '' }],
        },
      },
    ],
    [
      'an unknown behaviour check kind',
      {
        ...validItem,
        proof: {
          ...validItem.proof,
          behaviourChecks: [{ kind: 'eyeball', name: 'x', result: 'passed', evidence: 'y' }],
        },
      },
    ],
    [
      'an unknown behaviour check result',
      {
        ...validItem,
        proof: {
          ...validItem.proof,
          behaviourChecks: [{ kind: 'unit', name: 'x', result: 'green', evidence: 'y' }],
        },
      },
    ],
    [
      'a matched tier without a target pointer',
      {
        ...validItem,
        proof: {
          ...validItem.proof,
          tiers: [{ tier: 'tier0', outcome: 'matched', sourcePointer: 'a' }],
        },
      },
    ],
    [
      'a tier outside the four tiers',
      {
        ...validItem,
        proof: {
          ...validItem.proof,
          tiers: [{ tier: 'tier9', outcome: 'missing', sourcePointer: 'a' }],
        },
      },
    ],
    [
      'a duplicated tier entry',
      {
        ...validItem,
        proof: {
          ...validItem.proof,
          tiers: [
            { tier: 'tier0', outcome: 'missing', sourcePointer: 'a' },
            { tier: 'tier0', outcome: 'missing', sourcePointer: 'b' },
          ],
        },
      },
    ],
    [
      'an exception without a target difference',
      {
        ...validItem,
        proof: {
          ...validItem.proof,
          exceptions: [{ tier: 'tier2', sourceBehaviour: 'a', targetDifference: '', reason: 'r' }],
        },
      },
    ],
    [
      'negative leanness lines',
      {
        ...validItem,
        proof: {
          ...validItem.proof,
          leanness: { singleUseHelpers: [], productionLoc: -1, testLoc: 0 },
        },
      },
    ],
    [
      'an owner confirmation without a name',
      { ...validItem, proof: { ...validItem.proof, ownerConfirmation: { by: '', at: ISO } } },
    ],
    ['a zero ticket number', { ...validItem, tickets: [{ number: 0, kind: 'issue' }] }],
    [
      'an unknown override status',
      { ...validItem, statusOverride: { ...validItem.statusOverride, status: 'done' } },
    ],
  ])('rejects %s', (_name, value) => {
    expect(portItemSchema.safeParse(value).success).toBe(false)
  })
})

describe('ticketFactsSchema', () => {
  it('accepts a merged pull request', () => {
    const ticket = {
      number: 260,
      kind: 'pr',
      state: 'merged',
      labels: ['ready-for-agent'],
      mergedAt: ISO,
      closingIssues: [12],
    }
    expect(ticketFactsSchema.parse(ticket).state).toBe('merged')
  })

  it('accepts an issue closed as not planned', () => {
    const ticket = {
      number: 12,
      kind: 'issue',
      state: 'closed',
      stateReason: 'not_planned',
      labels: [],
      blockedBy: [9],
    }
    expect(ticketFactsSchema.parse(ticket).stateReason).toBe('not_planned')
  })

  it.each([
    ['a merged issue', { number: 12, kind: 'issue', state: 'merged', labels: [] }],
    ['an unknown state', { number: 12, kind: 'issue', state: 'done', labels: [] }],
    ['a negative number', { number: -1, kind: 'issue', state: 'open', labels: [] }],
    ['non-string labels', { number: 12, kind: 'issue', state: 'open', labels: [1] }],
  ])('rejects %s', (_name, value) => {
    expect(ticketFactsSchema.safeParse(value).success).toBe(false)
  })
})

describe('vocabularies', () => {
  it('lists the intended node kinds but keeps the vocabulary open', () => {
    expect(KNOWN_NODE_KINDS).toContain('IpcChannel')
    expect(KNOWN_NODE_KINDS).toContain('DataPoint')
    expect(KNOWN_NODE_KINDS).toContain('Statement')
    expect(nodeKindSchema.parse('NewKind')).toBe('NewKind')
  })

  it('lists the intended relations but keeps the vocabulary open', () => {
    expect(KNOWN_RELATIONS).toContain('ports_to')
    expect(KNOWN_RELATIONS).toContain('tracked_by')
    expect(relationSchema.parse('new_relation')).toBe('new_relation')
  })

  it('gives every status a category', () => {
    expect(Object.keys(STATUS_CATEGORIES).sort()).toEqual([...STATUSES].sort())
    expect(STATUS_CATEGORIES.unassessed).toBe('Backlog')
    expect(STATUS_CATEGORIES.inreview).toBe('In progress')
    expect(STATUS_CATEGORIES.ported).toBe('In progress')
    expect(STATUS_CATEGORIES.verified).toBe('Done')
    expect(STATUS_CATEGORIES.skipped).toBe('Skipped')
  })

  it('rejects a status outside the list', () => {
    expect(statusSchema.safeParse('done').success).toBe(false)
  })
})

describe('authoritative validation proof schema', () => {
  const hash = 'a'.repeat(64)
  const proofWithTimeout = (timeoutMs: number) => ({
    behaviourChecks: [],
    tiers: [],
    exceptions: [],
    authoritativeValidation: {
      contractVersion: 1 as const,
      implementationRevision: {
        portingRunId: 'run-port-1',
        branch: 'port/F-001-run-port-1',
        baseCommit: 'base1',
        headCommit: 'head1',
        treeHash: hash,
        authoritativeSourceCount: 1,
        authoritativeSourceDigest: hash,
      },
      configDigest: hash,
      config: {
        sources: { include: ['**/*.ts'], exclude: [] },
        validationCommands: [{ id: 'check', argv: ['node', 'check.cjs'], timeoutMs }],
        generatedArtifacts: [],
        tests: { command: ['node', 'test.cjs'], checkKind: 'unit' as const },
      },
      validationResults: [
        {
          id: 'check',
          argv: ['node', 'check.cjs'],
          exitCode: 0,
          outcome: 'passed' as const,
          startedAt: ISO,
          endedAt: ISO,
          durationMs: 1,
          logPath: '.atlas/runs/run-prove-1/validation-1-check-aaaaaaaa.log',
          logDigest: hash,
        },
      ],
      generatedArtifacts: [],
      tests: { command: ['node', 'test.cjs'], checkKind: 'unit' as const },
    },
  })

  it('bounds timeout fields in the proof schema at MAX_TIMEOUT_MS', () => {
    expect(proofRecordSchema.safeParse(proofWithTimeout(MAX_TIMEOUT_MS)).success).toBe(true)
    expect(proofRecordSchema.safeParse(proofWithTimeout(MAX_TIMEOUT_MS + 1)).success).toBe(false)
  })
})

describe('tier conformance outcomes (decision D35)', () => {
  const tierProof = (entry: Record<string, unknown>) => ({
    behaviourChecks: [
      { kind: 'unit', name: 'ask works', result: 'passed', evidence: 'pr-1 output' },
    ],
    tiers: [entry],
    exceptions: [],
  })

  it('accepts all six distinct outcomes with their required fields', () => {
    for (const entry of [
      {
        tier: 'tier0',
        outcome: 'matched',
        sourcePointer: 'a',
        targetPointer: 'b',
      },
      {
        tier: 'tier1',
        outcome: 'mismatched',
        sourcePointer: 'a',
        targetPointer: 'b',
      },
      {
        tier: 'tier2',
        outcome: 'genuinely-not-applicable',
        sourcePointer: 'a',
        rationale: 'the library has no data point layer',
      },
      {
        tier: 'tier3',
        outcome: 'extraction-unavailable',
        sourcePointer: 'a',
        rationale: 'tier not present in source/target extraction',
      },
      {
        tier: 'tier0',
        outcome: 'missing',
        sourcePointer: 'a',
      },
      {
        tier: 'tier1',
        outcome: 'excepted',
        sourcePointer: 'a',
        targetPointer: 'b',
      },
    ]) {
      expect(proofRecordSchema.safeParse(tierProof(entry)).success, entry.outcome).toBe(true)
    }
  })

  it('requires a rationale or structured support for genuinely-not-applicable and keeps historical free text readable', () => {
    for (const outcome of ['matched', 'mismatched', 'excepted']) {
      expect(
        proofRecordSchema.safeParse(tierProof({ tier: 'tier1', outcome, sourcePointer: 'a' }))
          .success,
        outcome,
      ).toBe(false)
    }
    expect(
      proofRecordSchema.safeParse(
        tierProof({ tier: 'tier0', outcome: 'genuinely-not-applicable', sourcePointer: 'a' }),
      ).success,
    ).toBe(false)
    for (const rationale of ['', '   ']) {
      expect(
        proofRecordSchema.safeParse(
          tierProof({
            tier: 'tier0',
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'a',
            rationale,
          }),
        ).success,
        rationale,
      ).toBe(false)
    }
    for (const rationale of [
      'tier not present in source/target extraction',
      'the tier was not extracted on the target side',
      'n/a',
    ]) {
      expect(
        proofRecordSchema.safeParse(
          tierProof({
            tier: 'tier0',
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'a',
            rationale,
          }),
        ).success,
        rationale,
      ).toBe(true)
    }
  })

  it('requires structured support on new proof writes while keeping historical vague records readable', () => {
    const supported = {
      tier: 'tier0',
      outcome: 'genuinely-not-applicable',
      sourcePointer: 'a',
      inapplicability: { basis: 'no-capability-layer', evidence: ['package.json'] },
    }
    expect(proofRecordWriteSchema.safeParse(tierProof(supported)).success).toBe(true)
    expect(
      proofRecordWriteSchema.safeParse(
        tierProof({
          ...supported,
          rationale: 'No tier 0 capability layer applies to the source.',
        }),
      ).success,
    ).toBe(true)
    for (const entry of [
      { ...supported, rationale: 'n/a' },
      { ...supported, rationale: 'N/A' },
      { ...supported, rationale: 'not applicable' },
      { ...supported, rationale: 'the library ships no screens or user-facing capability layer' },
      { ...supported, rationale: 'tier not present in source/target extraction' },
      { ...supported, rationale: 'the tier could not be extracted' },
      { ...supported, inapplicability: undefined },
      {
        ...supported,
        inapplicability: { basis: 'no-data-point-layer', evidence: ['package.json'] },
      },
      { ...supported, inapplicability: { basis: 'no-capability-layer', evidence: ['n/a'] } },
    ]) {
      expect(
        proofRecordWriteSchema.safeParse(tierProof(entry)).success,
        JSON.stringify(entry),
      ).toBe(false)
    }
    // Historical stored records with a vague rationale stay readable, never rejected or rewritten.
    const historical = proofRecordSchema.safeParse(
      tierProof({ ...supported, rationale: 'n/a', inapplicability: undefined }),
    )
    expect(historical.success).toBe(true)
  })

  it('refuses extraction-failure paraphrases and arbitrary free text on new writes and structured reads', () => {
    const badRationales = [
      'Ruby support is unavailable',
      'no support for Ruby',
      'the scanner is not installed',
      'the scanner is not available',
      'the extractor is incompatible with Ruby',
      'the extractor struggles with Ruby files',
      'the tool cannot handle Ruby files',
      'the tool has no Ruby support',
      'the scanner was never run, so there are no data points at tier3',
      'the scanner was never executed, so there are no data points',
      'Ruby is not handled by the scanner, so there is no data point layer',
      'we do not support Ruby, so the library has no data points at tier3',
      "Ruby isn't supported, so there is no tier3 data point layer",
      'there is no doubt this repository has full user-facing UI screens',
      'the repository has no tests and ships user-facing screens',
      'user-facing screens are absent from this repository',
      'screens do not exist in this library',
      'UI screens are not present',
      'the repository produces no Tier 1 components',
      'the repository is a plain library',
      'nothing to port here',
    ]
    for (const rationale of badRationales) {
      const entry = {
        tier: 'tier0',
        outcome: 'genuinely-not-applicable',
        sourcePointer: 'a',
        rationale,
        inapplicability: { basis: 'no-capability-layer', evidence: ['package.json'] },
      }
      expect(proofRecordWriteSchema.safeParse(tierProof(entry)).success, rationale).toBe(false)
      expect(proofRecordSchema.safeParse(tierProof(entry)).success, rationale).toBe(false)
    }
  })

  it('accepts tier-appropriate structured basis claims with omitted or canonical rationale', () => {
    for (const [tier, basis, canonical] of [
      ['tier0', 'no-capability-layer', 'No tier 0 capability layer applies to the source.'],
      ['tier1', 'no-component-layer', 'No tier 1 component layer applies to the source.'],
      ['tier2', 'no-connection-layer', 'No tier 2 connection layer applies to the source.'],
      ['tier3', 'no-data-point-layer', 'No tier 3 data point layer applies to the source.'],
    ] as const) {
      for (const rationale of [undefined, canonical]) {
        const entry = {
          tier,
          outcome: 'genuinely-not-applicable',
          sourcePointer: 'a',
          ...(rationale === undefined ? {} : { rationale }),
          inapplicability: { basis, evidence: ['package.json'] },
        }
        expect(proofRecordWriteSchema.safeParse(tierProof(entry)).success, `${tier} ${basis}`).toBe(
          true,
        )
      }
    }
  })

  it('requires a D38 inapplicability gate record on approvers and rejects placeholder evidence', () => {
    const supported = {
      tier: 'tier0',
      outcome: 'genuinely-not-applicable',
      sourcePointer: 'a',
      inapplicability: { basis: 'no-capability-layer', evidence: ['package.json'] },
    }
    expect(proofRecordSchema.safeParse(tierProof(supported)).success).toBe(true)
    expect(
      proofRecordSchema.safeParse(tierProof({ ...supported, approver: 'handwritten' })).success,
    ).toBe(false)
    expect(
      proofRecordSchema.safeParse(
        tierProof({
          ...supported,
          approver: 'Dana',
          gateRecord: ownerInapplicabilityGateRecord({ action: 'exception.approve' }),
        }),
      ).success,
    ).toBe(false)
    expect(
      proofRecordSchema.safeParse(
        tierProof({
          ...supported,
          approver: 'Dana',
          gateRecord: ownerInapplicabilityGateRecord({ identityKind: 'agent' }),
        }),
      ).success,
    ).toBe(false)
    expect(
      proofRecordSchema.safeParse(
        tierProof({
          ...supported,
          approver: 'Dana',
          gateRecord: ownerInapplicabilityGateRecord({ validationOnly: true }),
        }),
      ).success,
    ).toBe(false)
    expect(
      proofRecordSchema.safeParse(
        tierProof({
          ...supported,
          approver: 'Dana',
          gateRecord: ownerInapplicabilityGateRecord(),
        }),
      ).success,
    ).toBe(true)
    for (const evidence of ['placeholder', 'todo', 'fabricated', 'xxxx', 'abcd', 'file.txt']) {
      expect(
        proofRecordWriteSchema.safeParse(
          tierProof({
            ...supported,
            inapplicability: { basis: 'no-capability-layer', evidence: [evidence] },
          }),
        ).success,
        evidence,
      ).toBe(false)
    }
  })

  it('keeps historical stored proofs with legacy excepted outcomes and incomplete tiers readable', () => {
    const historical = {
      behaviourChecks: [],
      tiers: [
        {
          tier: 'tier0',
          outcome: 'excepted',
          sourcePointer: 'agent-desk:File/parser.py',
          targetPointer: 'nexuus-bot:File/parser.ts',
        },
      ],
      exceptions: [
        {
          tier: 'tier0',
          sourceBehaviour: 'source tier not extracted',
          targetDifference: 'target tier not extracted',
          reason: 'tier not present in source/target extraction',
        },
      ],
    }
    const parsed = proofRecordSchema.safeParse(historical)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.tiers[0]?.outcome).toBe('excepted')
    }
  })
})
