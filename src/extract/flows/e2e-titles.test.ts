import { describe, expect, it } from 'vitest'
import type { MentionVocabulary } from './common.ts'
import { parseE2eTitles } from './e2e-titles.ts'
import { documentedFlowSchema } from './shapes.ts'
import { loadFixture } from './test-utils.ts'

const VOCABULARY: MentionVocabulary = { screens: ['Dashboard', 'Settings'], actions: [] }

const fixture = loadFixture('e2e/e2e-smoke.ts')

describe('parseE2eTitles', () => {
  it('reads the test titles of one spec file as one flow', () => {
    const result = parseE2eTitles(fixture, VOCABULARY)

    expect(result.issues).toEqual([])
    expect(result.flows).toHaveLength(1)
    const flow = result.flows[0]
    if (flow === undefined) throw new Error('expected one flow')
    expect(documentedFlowSchema.parse(flow)).toEqual(flow)
    expect(flow.id).toBe('nexuus-bot:Flow/e2e-smoke')
    expect(flow.name).toBe('smoke')
    expect(flow.kind).toBe('e2e-titles')
    expect(flow.sourceDocument).toEqual({
      repository: 'nexuus-bot',
      path: 'e2e/smoke.spec.ts',
      startLine: 1,
      endLine: 8,
    })
    expect(flow.steps.map((step) => step.text)).toEqual([
      'the packaged desk shell opens and switches views',
    ])
    expect(flow.steps[0]?.evidence.startLine).toBe(8)
  })

  it('names the flow after the describe block when there is one', () => {
    const result = parseE2eTitles(
      {
        repository: 'nexuus-bot',
        path: 'e2e/settings.spec.ts',
        text: "test.describe('settings', () => {\n  test('saves Settings', async () => {})\n})\n",
      },
      VOCABULARY,
    )
    expect(result.flows[0]?.name).toBe('settings')
    expect(result.flows[0]?.id).toBe('nexuus-bot:Flow/e2e-settings')
    expect(result.flows[0]?.steps.map((step) => step.text)).toEqual(['saves Settings'])
    expect(result.flows[0]?.steps[0]?.mentions).toEqual([
      { kind: 'screen', name: 'Settings', match: 'exact' },
    ])
  })

  it('reads no flow from a file with no literal test titles', () => {
    const result = parseE2eTitles({
      repository: 'nexuus-bot',
      path: 'e2e/updater.spec.ts',
      text: "import { test } from '@playwright/test'\ntest(downloadTestName, async () => {})\n",
    })
    expect(result).toEqual({ flows: [], issues: [] })
  })

  it('skips a title that is not a literal and keeps the others in order', () => {
    const result = parseE2eTitles({
      repository: 'nexuus-bot',
      path: 'e2e/mixed.spec.ts',
      text: [
        "test('first', async () => {})",
        'test(someName, async () => {})',
        "test('third', async () => {})",
      ].join('\n'),
    })
    expect(result.flows[0]?.steps.map((step) => step.text)).toEqual(['first', 'third'])
  })

  it('reads a title across lines and unescapes quotes', () => {
    const result = parseE2eTitles({
      repository: 'nexuus-bot',
      path: 'e2e/long.spec.ts',
      text: "test(\n  'it reads \\'a quote\\' and continues',\n  async () => {},\n)\n",
    })
    const step = result.flows[0]?.steps[0]
    expect(step?.text).toBe("it reads 'a quote' and continues")
    expect(step?.evidence).toEqual({
      repository: 'nexuus-bot',
      path: 'e2e/long.spec.ts',
      startLine: 1,
      endLine: 2,
    })
  })

  it('reads a title after a line or a block comment', () => {
    const result = parseE2eTitles({
      repository: 'nexuus-bot',
      path: 'e2e/commented.spec.ts',
      text: [
        'test( // why',
        "  'after a line comment', async () => {})",
        "test(/* why */ 'after a block comment', async () => {})",
      ].join('\n'),
    })
    expect(result.flows[0]?.steps.map((step) => step.text)).toEqual([
      'after a line comment',
      'after a block comment',
    ])
  })

  it('skips a title string that is never closed', () => {
    const result = parseE2eTitles({
      repository: 'nexuus-bot',
      path: 'e2e/broken.spec.ts',
      text: "test('never closed",
    })
    expect(result).toEqual({ flows: [], issues: [] })
  })

  it('skips a template title with interpolation', () => {
    const result = parseE2eTitles({
      repository: 'nexuus-bot',
      path: 'e2e/template.spec.ts',
      text: `test(\`download \${name}\`, async () => {})\n`,
    })
    expect(result).toEqual({ flows: [], issues: [] })
  })

  it('unescapes the title and skips a title broken by a newline or a comment', () => {
    const escaped = parseE2eTitles({
      repository: 'nexuus-bot',
      path: 'e2e/escapes.spec.ts',
      text: "test('a\\tb\\rc\\nd', async () => {})",
    })
    expect(escaped.flows[0]?.steps[0]?.text).toBe('a\tb\rc\nd')

    const broken = parseE2eTitles({
      repository: 'nexuus-bot',
      path: 'e2e/broken.spec.ts',
      text: "test('open\nstill open', async () => {})\ntest(/* never closed",
    })
    expect(broken).toEqual({ flows: [], issues: [] })
  })

  it('reads no flow from an empty file', () => {
    expect(
      parseE2eTitles({ repository: 'nexuus-bot', path: 'e2e/empty.spec.ts', text: '' }),
    ).toEqual({ flows: [], issues: [] })
  })
})
