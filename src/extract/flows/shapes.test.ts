import { describe, expect, it } from 'vitest'
import {
  documentedFlowSchema,
  evidencePointerSchema,
  flowStepSchema,
  mentionSchema,
} from './shapes.ts'

const pointer = {
  repository: 'agent-desk' as const,
  path: 'MVP.md',
  startLine: 16,
  endLine: 25,
}

const step = {
  index: 1,
  text: 'Fresh desk',
  evidence: { ...pointer, startLine: 18, endLine: 18 },
  mentions: [{ kind: 'screen' as const, name: 'Dashboard', match: 'exact' as const }],
}

describe('evidencePointerSchema', () => {
  it('accepts a pointer into one repository document', () => {
    expect(evidencePointerSchema.parse(pointer)).toEqual(pointer)
  })

  it('rejects a range that ends before it starts', () => {
    expect(evidencePointerSchema.safeParse({ ...pointer, endLine: 15 }).success).toBe(false)
  })

  it('rejects a repository that is not one of the two', () => {
    expect(evidencePointerSchema.safeParse({ ...pointer, repository: 'shared' }).success).toBe(
      false,
    )
  })
})

describe('mentionSchema', () => {
  it('accepts a linked screen, a linked action and an unknown name', () => {
    expect(mentionSchema.parse({ kind: 'screen', name: 'Inbox', match: 'exact' })).toEqual({
      kind: 'screen',
      name: 'Inbox',
      match: 'exact',
    })
    expect(mentionSchema.parse({ kind: 'action', name: 'Retest', match: 'case' })).toEqual({
      kind: 'action',
      name: 'Retest',
      match: 'case',
    })
    expect(mentionSchema.parse({ kind: 'unknown', name: 'Retest' })).toEqual({
      kind: 'unknown',
      name: 'Retest',
    })
  })

  it('rejects a known name without its match, and an unknown kind', () => {
    expect(mentionSchema.safeParse({ kind: 'screen', name: 'Inbox' }).success).toBe(false)
    expect(mentionSchema.safeParse({ kind: 'screen', name: '', match: 'exact' }).success).toBe(
      false,
    )
    expect(mentionSchema.safeParse({ kind: 'panel', name: 'Retest', match: 'exact' }).success).toBe(
      false,
    )
  })
})

describe('flowStepSchema', () => {
  it('accepts a step without an item and one with an item id', () => {
    expect(flowStepSchema.parse(step)).toEqual(step)
    expect(flowStepSchema.parse({ ...step, itemId: 'F-043' }).itemId).toBe('F-043')
  })

  it('rejects an item id that is not a port item id', () => {
    expect(flowStepSchema.safeParse({ ...step, itemId: 'P-012' }).success).toBe(false)
  })

  it('rejects an index below one', () => {
    expect(flowStepSchema.safeParse({ ...step, index: 0 }).success).toBe(false)
  })
})

describe('documentedFlowSchema', () => {
  const flow = {
    schemaVersion: 1 as const,
    id: 'agent-desk:Flow/mvp-walk',
    name: 'MVP walk',
    kind: 'mvp-walk' as const,
    sourceDocument: pointer,
    provenance: 'parsed' as const,
    steps: [step],
  }

  it('accepts a parsed documented flow', () => {
    expect(documentedFlowSchema.parse(flow)).toEqual(flow)
  })

  it('accepts the proposed and confirmed provenances a flow may carry', () => {
    for (const provenance of ['proposed', 'confirmed'] as const) {
      expect(documentedFlowSchema.parse({ ...flow, provenance }).provenance).toBe(provenance)
    }
  })

  it('rejects override provenance: a flow is parsed, proposed or confirmed', () => {
    expect(documentedFlowSchema.safeParse({ ...flow, provenance: 'override' }).success).toBe(false)
  })

  it('rejects a flow with no steps', () => {
    expect(documentedFlowSchema.safeParse({ ...flow, steps: [] }).success).toBe(false)
  })

  it('rejects an unknown document kind', () => {
    expect(documentedFlowSchema.safeParse({ ...flow, kind: 'readme' }).success).toBe(false)
  })

  it('rejects an id that is not a Flow node id of one of the two repositories', () => {
    for (const id of [
      'mvp-walk',
      'shared:Flow/mvp-walk',
      'agent-desk:Screen/dashboard',
      'agent-desk:Flow',
      'agent-desk:Flow/',
    ]) {
      expect(documentedFlowSchema.safeParse({ ...flow, id }).success).toBe(false)
    }
  })

  it('accepts a Flow node id on either repository role', () => {
    for (const id of ['agent-desk:Flow/mvp-walk', 'nexuus-bot:Flow/north-star-1']) {
      expect(documentedFlowSchema.parse({ ...flow, id }).id).toBe(id)
    }
  })
})
