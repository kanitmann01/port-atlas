import type { Provenance } from '../../../src/shared/vocab.ts'

export const PROVENANCE_LABELS = {
  parsed: 'Parsed',
  proposed: 'AI proposed',
  confirmed: 'Confirmed',
  override: 'Override',
} satisfies Record<Provenance, string>

/**
 * The provenance of a fact, always written. A parsed fact is quiet and plain;
 * a proposal is italic, because it is not a fact yet; a confirmed fact is
 * strong text; an override is underlined, because a person's value replaced
 * a derived one.
 */
const STYLES: Record<Provenance, string> = {
  parsed: 'border-rule text-muted',
  proposed: 'border-rule-strong text-text-2 italic',
  confirmed: 'border-rule-strong text-text',
  override: 'border-rule-strong text-text underline decoration-dotted',
}

/** One provenance label in a bordered pill: the word, never implied by colour. */
export function ProvenanceChip({ provenance }: { provenance: Provenance }) {
  return (
    <span
      data-provenance={provenance}
      className={`inline-flex min-h-5 items-center gap-1 rounded-pill border px-1.5 text-caption whitespace-nowrap ${STYLES[provenance]}`}
    >
      {PROVENANCE_LABELS[provenance]}
    </span>
  )
}
