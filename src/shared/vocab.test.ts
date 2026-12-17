import { describe, expect, it } from 'vitest'
import {
  hasStructuralAbsenceClaim,
  inapplicabilitySupportIssue,
  isExtractionFailureRationale,
  isSpecificExtractionReason,
  isSubstantiveInapplicabilityRationale,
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
    'the library contains no data points at tier3',
    'this library contains no component layer at tier1',
  ])('accepts a substantive structural rationale: %s', (rationale) => {
    expect(isVagueInapplicabilityRationale(rationale)).toBe(false)
    expect(isExtractionFailureRationale(rationale)).toBe(false)
  })

  it.each([
    ['tier0', 'the repository has no UI and produces no Tier 0 capabilities'],
    ['tier1', 'the repository produces no Tier 1 components'],
    ['tier1', 'the codebase builds no tier1 components'],
    ['tier3', 'the library produces no UI and no data points at tier3'],
    ['tier3', 'this component generates no screens and no data points at tier3'],
    ['tier3', 'the module emits no tier3 data points'],
    ['tier2', 'the repository contains no connections or links between modules'],
    ['tier0', 'the source does not have user-facing screens'],
    ['tier1', 'without a component layer, the module is a plain library'],
  ])('accepts a structural absence rationale tied to %s: %s', (tier, rationale) => {
    expect(hasStructuralAbsenceClaim(rationale, tier as 'tier0')).toBe(true)
    expect(isExtractionFailureRationale(rationale)).toBe(false)
    expect(isSubstantiveInapplicabilityRationale(rationale, tier as 'tier0')).toBe(true)
  })

  it.each([
    ['tier0', 'the repository is a plain library'],
    ['tier1', 'nothing to port here'],
    ['tier3', 'the repository has no Tier 1 components'],
    ['tier1', 'the repository has no Tier 3 data points'],
    ['tier0', 'the library has a small footprint'],
  ])(
    'rejects a rationale without a tier-appropriate structural absence (%s): %s',
    (tier, rationale) => {
      expect(isSubstantiveInapplicabilityRationale(rationale, tier as 'tier0')).toBe(false)
    },
  )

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
    'the extractor cannot read Ruby files',
    'the scanner lacks Ruby support',
    'the extraction tool was unable to parse Ruby files',
    'this tier was omitted because Ruby is not supported',
    'tier 3 could not be retrieved because the Ruby grammar is missing',
    'the parser failed to read Ruby files',
    'this tier was not built because the parser crashes on Ruby files',
    'Ruby support is unavailable',
    'no support for Ruby',
    'the scanner is not installed',
    'the scanner is not available',
    'the extractor is incompatible with Ruby',
    'the extractor struggles with Ruby files',
    'the tool cannot handle Ruby files',
    'the tool has no Ruby support',
    'the tool does not support Ruby',
    'the analyzer cannot parse Ruby files',
    'Ruby files could not be parsed by the importer',
    'no Ruby support is available',
    'the parser is not compatible with Ruby',
  ])('detects extraction-failure language including paraphrases: %s', (rationale) => {
    expect(isExtractionFailureRationale(rationale)).toBe(true)
    expect(isSubstantiveInapplicabilityRationale(rationale, 'tier0')).toBe(false)
  })

  it('recognizes concrete specific extraction reasons but not generic or unrelated text', () => {
    for (const rationale of [
      'scanner skipped Ruby files',
      'unsupported language: Ruby',
      'tier3 scanner skipped .rb files',
      'tier 3 not extracted because Ruby unsupported',
      'scanner skipped Ruby files; tier not extracted',
    ]) {
      expect(isSpecificExtractionReason(rationale), rationale).toBe(true)
    }
    for (const rationale of [
      'The tier was not extracted on the target side',
      'The tier is not present in source/target extraction',
      'no target nodes for this item in the current build',
      'the extractor output was ignored because the target team chose a different design for this screen',
      'the extractor output was not used because the target team implemented a different design in v2.0',
      'Extraction of this tier did not run because we will go with the default design',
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
    for (const pointer of [
      'n/a',
      'x',
      'the',
      '   ',
      'placeholder',
      'todo',
      'fabricated',
      'xxxx',
      'abcd',
      'file.txt',
    ]) {
      expect(
        inapplicabilitySupportIssue({
          ...base,
          inapplicability: { basis: 'no-capability-layer', evidence: [pointer] },
        }),
        pointer,
      ).toContain('concrete pointer')
    }
    for (const pointer of ['package.json', 'src/ask.py:1', 'agent-desk:File/src/lib.py']) {
      expect(
        inapplicabilitySupportIssue({
          ...base,
          inapplicability: { basis: 'no-capability-layer', evidence: [pointer] },
        }),
        pointer,
      ).toBeUndefined()
    }
    expect(
      inapplicabilitySupportIssue({
        ...base,
        rationale: 'no nodes were generated for this tier by the extraction pipeline',
      }),
    ).toContain('extraction failure')
  })
})
