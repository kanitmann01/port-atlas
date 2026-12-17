import { describe, expect, it } from 'vitest'
import {
  canonicalInapplicabilityRationale,
  displayedInapplicabilityRationale,
  inapplicabilityRationaleIssue,
  inapplicabilitySupportIssue,
  isCanonicalInapplicabilityRationale,
  isExtractionFailureRationale,
  isReadableInapplicabilityRationale,
  isSpecificExtractionReason,
  isVagueInapplicabilityRationale,
} from './vocab.ts'

describe('structured inapplicability support', () => {
  const base = {
    tier: 'tier0' as const,
    inapplicability: { basis: 'no-capability-layer', evidence: ['agent-desk:File/src/lib.py'] },
  }

  it('derives deterministic canonical rationale strings from basis codes', () => {
    expect(canonicalInapplicabilityRationale('no-capability-layer')).toBe(
      'No tier 0 capability layer applies to the source.',
    )
    expect(canonicalInapplicabilityRationale('no-component-layer')).toBe(
      'No tier 1 component layer applies to the source.',
    )
    expect(canonicalInapplicabilityRationale('no-connection-layer')).toBe(
      'No tier 2 connection layer applies to the source.',
    )
    expect(canonicalInapplicabilityRationale('no-data-point-layer')).toBe(
      'No tier 3 data point layer applies to the source.',
    )
    expect(isCanonicalInapplicabilityRationale(undefined, 'no-capability-layer')).toBe(true)
    expect(
      isCanonicalInapplicabilityRationale(
        canonicalInapplicabilityRationale('no-capability-layer'),
        'no-capability-layer',
      ),
    ).toBe(true)
    expect(isCanonicalInapplicabilityRationale('n/a', 'no-capability-layer')).toBe(false)
    expect(displayedInapplicabilityRationale('n/a', 'no-capability-layer')).toBe('n/a')
    expect(displayedInapplicabilityRationale(undefined, 'no-capability-layer')).toBe(
      'No tier 0 capability layer applies to the source.',
    )
    expect(displayedInapplicabilityRationale(undefined, 'unknown')).toBeUndefined()
  })

  it.each([
    ['tier0', 'no-capability-layer'],
    ['tier1', 'no-component-layer'],
    ['tier2', 'no-connection-layer'],
    ['tier3', 'no-data-point-layer'],
  ] as const)('accepts structured support for %s with %s and no free text', (tier, basis) => {
    const entry = { tier, inapplicability: { basis, evidence: ['src/ask.py:1'] } }
    expect(inapplicabilitySupportIssue(entry)).toBeUndefined()
    expect(inapplicabilityRationaleIssue(entry)).toBeUndefined()
    expect(
      inapplicabilityRationaleIssue({
        ...entry,
        rationale: canonicalInapplicabilityRationale(basis),
      }),
    ).toBeUndefined()
  })

  it('rejects missing, wrong-basis and placeholder structured support and refuses free-form rationale', () => {
    expect(inapplicabilitySupportIssue({ tier: 'tier0' })).toContain('structured inapplicability')
    expect(
      inapplicabilitySupportIssue({
        tier: 'tier0',
        rationale: 'n/a',
        inapplicability: { basis: 'no-data-point-layer', evidence: ['src/ask.py:1'] },
      }),
    ).toEqual('its inapplicability basis must be no-capability-layer for tier0')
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
          tier: 'tier0',
          inapplicability: { basis: 'no-capability-layer', evidence: [pointer] },
        }),
        pointer,
      ).toContain('concrete pointer')
    }
    for (const pointer of ['package.json', 'src/ask.py:1', 'agent-desk:File/src/lib.py']) {
      expect(
        inapplicabilitySupportIssue({
          tier: 'tier0',
          inapplicability: { basis: 'no-capability-layer', evidence: [pointer] },
        }),
        pointer,
      ).toBeUndefined()
    }
    expect(inapplicabilitySupportIssue({ ...base, rationale: 'n/a' })).toContain(
      'canonical product string',
    )
    expect(
      inapplicabilitySupportIssue({
        ...base,
        rationale: 'no nodes were generated for this tier by the extraction pipeline',
      }),
    ).toContain('canonical product string')
  })

  it.each([
    'n/a',
    'N/A',
    'not applicable',
    'no doubt this repository has full user-facing UI screens',
    'the repository has no tests and ships user-facing screens',
    'the repository has no tests, but the UI screens are present',
    'user-facing screens are absent from this repository',
    'screens do not exist in this library',
    'UI screens are not present',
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
    'the repository has no UI capabilities, and its extraction succeeded',
    'the repository has no UI capabilities, and the extraction pipeline was complete',
    'the extraction found no UI capabilities',
    'the repository produces no Tier 1 components',
  ])('refuses arbitrary free text in the strict rationale field: %s', (rationale) => {
    expect(inapplicabilityRationaleIssue({ ...base, rationale })).toContain(
      'canonical product string',
    )
  })

  it('keeps historical free text readable without treating it as qualification', () => {
    for (const rationale of [
      'n/a',
      'the repository produces no Tier 1 components',
      'the scanner was never run, so there are no data points at tier3',
    ]) {
      expect(isReadableInapplicabilityRationale(rationale)).toBe(true)
    }
    expect(isReadableInapplicabilityRationale(undefined)).toBe(false)
    expect(isReadableInapplicabilityRationale('   ')).toBe(false)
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
  ])(
    'keeps extraction-failure detection for normalization of extraction reasons: %s',
    (rationale) => {
      expect(isExtractionFailureRationale(rationale)).toBe(true)
    },
  )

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

  it('retains vague-text classification for normalization only', () => {
    expect(isVagueInapplicabilityRationale('n/a')).toBe(true)
    expect(isVagueInapplicabilityRationale('the repository produces no Tier 1 components')).toBe(
      false,
    )
  })
})
