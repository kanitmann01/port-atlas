/// <reference types="node" />
// The design lint: console sources may only reach the palette through
// tokens. This file is its own exception (it contains the banned patterns
// as data), fixtures are excluded because they pin values verbatim, and
// token-parity.test.ts is excluded for the same reason: it pins the palette
// values and the measured contrast ratios as independent literals.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const consoleSrc = resolve('console/src')

function walk(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      files.push(...walk(full))
    } else if (/\.tsx?$/.test(entry)) {
      files.push(full)
    }
  }
  return files
}

const sources = walk(consoleSrc).filter(
  (file) =>
    !file.endsWith('design-lint.test.ts') &&
    !file.endsWith('token-parity.test.ts') &&
    !file.includes('__fixtures__'),
)

const RULES: Array<{ name: string; pattern: RegExp }> = [
  { name: 'hex colour', pattern: /#[0-9a-fA-F]{3,8}\b/ },
  { name: 'rgb() colour', pattern: /\brgba?\(/i },
  { name: 'hsl() colour', pattern: /\bhsla?\(/i },
  { name: 'gradient', pattern: /gradient/i },
  { name: 'box-shadow', pattern: /box-?shadow/i },
  { name: 'transition: all', pattern: /transition\s*:\s*all\b|\btransition-all\b/ },
  { name: 'numeric border-radius', pattern: /border-?[Rr]adius\s*:\s*['"]?\d|rounded-\[\d+px\]/ },
]

const NAMED_COLOURS = new Set([
  'amber',
  'black',
  'blue',
  'brown',
  'cyan',
  'emerald',
  'fuchsia',
  'gold',
  'gray',
  'green',
  'grey',
  'indigo',
  'lime',
  'magenta',
  'maroon',
  'navy',
  'olive',
  'orange',
  'pink',
  'purple',
  'red',
  'rose',
  'silver',
  'teal',
  'violet',
  'white',
  'yellow',
  'zinc',
])

const STYLE_VALUE =
  /(?:^|[^\w-])(?:color|background|backgroundColor|borderColor|fill|stroke|outlineColor)\s*:\s*['"]([a-zA-Z]+)['"]/g
const TAILWIND_COLOUR =
  /\b(?:bg|text|border|fill|stroke|outline|from|via|to)-(?:white|black|(?:slate|gray|grey|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?:-\d{2,3})?)\b/

/** Named colours passed as a style value or a Tailwind palette class. */
function namedColourHits(text: string): string[] {
  const hits: string[] = []
  for (const match of text.matchAll(STYLE_VALUE)) {
    const value = match[1]
    if (value && NAMED_COLOURS.has(value.toLowerCase())) {
      hits.push(`named colour value: ${value}`)
    }
  }
  const tailwind = TAILWIND_COLOUR.exec(text)
  if (tailwind) {
    hits.push(`named colour class: ${tailwind[0]}`)
  }
  return hits
}

describe('console sources carry no literal design values', () => {
  it('finds at least the shell sources to lint', () => {
    expect(sources.length).toBeGreaterThan(0)
  })

  it('walks the kit folder, so every primitive is held to the same rules', () => {
    const kit = sources.filter((file) => relative(consoleSrc, file).startsWith(`kit${sep}`))
    expect(kit.length).toBeGreaterThan(0)
  })

  it('uses tokens only across console sources', () => {
    const violations: string[] = []
    for (const file of sources) {
      const text = readFileSync(file, 'utf8')
      const name = relative(consoleSrc, file)
      for (const rule of RULES) {
        if (rule.pattern.test(text)) {
          violations.push(`${name}: ${rule.name}`)
        }
      }
      for (const hit of namedColourHits(text)) {
        violations.push(`${name}: ${hit}`)
      }
    }
    expect(violations).toEqual([])
  })
})

describe('the console stylesheet keeps the design master', () => {
  const css = readFileSync(join(consoleSrc, 'index.css'), 'utf8')
  const lower = css.toLowerCase()

  it('carries no gradient, shadow or transition: all', () => {
    expect(lower).not.toContain('gradient')
    expect(lower).not.toContain('box-shadow')
    expect(lower).not.toContain('transition: all')
    expect(lower).not.toContain('transition:all')
  })

  it('draws a visible focus ring from the focus token', () => {
    expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus\)/)
  })

  it('freezes motion in one reduced-motion block', () => {
    expect(css.match(/@media \(prefers-reduced-motion: reduce\)/g) ?? []).toHaveLength(1)
    expect(css).toMatch(/transition: none !important/)
    expect(css).toMatch(/animation: none !important/)
  })
})
