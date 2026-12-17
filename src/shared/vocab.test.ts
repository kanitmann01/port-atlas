import { describe, expect, it } from 'vitest'
import {
  inapplicabilitySupportIssue,
  isExtractionFailureRationale,
  isSpecificExtractionReason,
  isVagueInapplicabilityRationale,
} from './vocab.ts'

describe('inapplicability rationale classification', () => {
  it.each([
    'n/a',
    'N/A',
    'na',
    'not applicable',
    'this tier is not applicable',
    'does not apply',
    'not relevant here',
  ])('treats %s as vague', (rationale) => {
    expect(isVagueInapplicabilityRationale(rationale)).toBe(true)
  })

  it.each([
    'a library repository has no user-facing capability layer',
    'the parser holds no data points inside functions',
    'the repository exports a parser library and ships no screens',
  ])('accepts a substantive structural rationale: %s', (rationale) => {
    expect(isVagueInapplicabilityRationale(rationale)).toBe(false)
    expect(isExtractionFailureRationale(rationale)).toBe(false)
  })

  it.each([
    'no nodes were generated for this tier by the extraction pipeline',
    'the source did not yield any nodes for this tier',
    'the parser did not produce tier 3 nodes',
    'the tier was not captured in the graph',
    'there are no tier 3 nodes in the graph',
    'the tier was not extracted on the target side',
    'The tier is not present in source/target extraction',
    'extraction failed for this tier',
    'unsupported language: Ruby',
    'scanner skipped Ruby files',
  ])('detects extraction-failure language including paraphrases: %s', (rationale) => {
    expect(isExtractionFailureRationale(rationale)).toBe(true)
  })

  it('recognizes short specific extraction reasons but not generic or unrelated text', () => {
    for (const rationale of [
      'scanner skipped Ruby files',
      'unsupported language: Ruby',
      'tier3 scanner skipped .rb files',
    ]) {
      expect(isSpecificExtractionReason(rationale), rationale).toBe(true)
    }
    for (const rationale of [
      'The tier was not extracted on the target side',
      'The tier is not present in source/target extraction',
      'no target nodes for this item in the current build',
      'the extractor output was ignored because the target team chose a different design for this screen',
    ]) {
      expect(isSpecificExtractionReason(rationale), rationale).toBe(false)
    }
  })

  it('rejects placeholder evidence and extraction-failure rationales in structured support', () => {
    const base = {
      tier: 'tier0' as const,
      outcome: 'genuinely-not-applicable' as const,
      rationale: 'a library repository has no user-facing capability layer',
      inapplicability: { basis: 'no-capability-layer', evidence: ['agent-desk:File/src/lib.py'] },
    }
    expect(inapplicabilitySupportIssue(base)).toBeUndefined()
    for (const pointer of ['n/a', 'x', 'the', '   ']) {
      expect(
        inapplicabilitySupportIssue({
          ...base,
          inapplicability: { basis: 'no-capability-layer', evidence: [pointer] },
        }),
        pointer,
      ).toContain('concrete pointer')
    }
    expect(
      inapplicabilitySupportIssue({
        ...base,
        rationale: 'no nodes were generated for this tier by the extraction pipeline',
      }),
    ).toContain('extraction failure')
  })
})
