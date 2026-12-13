import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSeam,
  git,
  openSeamStore,
  parseJson,
  runInProcess,
  type Seam,
} from './seam.test-utils.ts'

const FIXTURES = join(import.meta.dirname, '..', '..', 'test', 'fixtures', 'agent-desk-screens')

interface Warning {
  extractor: string
  path: string
  line?: number
  message: string
}

interface BuildJson {
  warnings: Warning[]
}

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

/**
 * Copy the fixture exports into the throwaway repositories and commit them:
 * the source keeps the whole screen slice, the target one settings file.
 */
function populate(s: Seam): void {
  cpSync(FIXTURES, s.source, { recursive: true })
  mkdirSync(join(s.target, 'src/shared'), { recursive: true })
  writeFileSync(
    join(s.target, 'src/shared/settings.ts'),
    [
      'const toggle = (key: string, defaultValue: boolean) => ({ key, kind: "boolean", defaultValue })',
      'export const SETTING_DEFINITIONS = [',
      "  toggle('mail_enabled', false),",
      ']',
      '',
    ].join('\n'),
  )
  for (const repo of [s.source, s.target]) {
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'fixture files')
  }
}

async function init(s: Seam): Promise<void> {
  const result = await runInProcess(s, [
    'init',
    '--source',
    s.source,
    '--target',
    s.target,
    '--owner',
    'acme',
  ])
  expect(result.code, result.stderr).toBe(0)
}

/** Build the workspace and return the parsed JSON, asserting success. */
async function build(s: Seam, env = s.env): Promise<BuildJson> {
  const result = await runInProcess(s, ['build', '--json'], env)
  expect(result.code, result.stderr).toBe(0)
  return parseJson<BuildJson>(result)
}

describe('the registry links after a build', { timeout: 120_000 }, () => {
  it('links a Screen to its files and a Setting to its File in both repositories', async () => {
    const s = seam()
    populate(s)
    await init(s)
    await build(s)

    const store = openSeamStore(s)
    try {
      const out = (id: string) =>
        store
          .getEdgesOf(id, 'out')
          .map((edge) => `${edge.relation} ${edge.target}`)
          .sort()
      expect(out('agent-desk:Screen/agents')).toEqual([
        'contains agent-desk:File/frontend/src/agents/AgentsApp.tsx',
        'contains agent-desk:File/frontend/src/agents/outcome.ts',
        'contains agent-desk:File/frontend/src/agents/roster/form.ts',
        'contains agent-desk:File/frontend/src/agents/roster/index.ts',
        'contains agent-desk:File/frontend/src/agents/types.ts',
      ])
      // The root screen's module is frontend/src, so shared code is its own.
      expect(out('agent-desk:Screen/root')).toContain(
        'contains agent-desk:File/frontend/src/components/Button.tsx',
      )
      // The substrate's own File contains Symbol edge is there too; the
      // registry adds the Setting.
      expect(out('nexuus-bot:File/src/shared/settings.ts')).toContain(
        'contains nexuus-bot:Setting/mail_enabled',
      )
    } finally {
      store.close()
    }
  })

  it('drops and counts a file edge the substrate never produced', async () => {
    const s = seam()
    populate(s)
    await init(s)
    const env = { ...s.env, ATLAS_STUB_SKIP: 'frontend/src/components/Button.tsx' }

    const payload = await build(s, env)

    expect(
      payload.warnings.filter(
        (warning) =>
          warning.extractor === 'agent-desk-registry' && warning.message.startsWith('Dropped'),
      ),
    ).toEqual([
      {
        extractor: 'agent-desk-registry',
        path: 'agent-desk:Screen/root',
        message:
          'Dropped 1 edge whose endpoints are not nodes of this build (first: agent-desk:Screen/root|contains|agent-desk:File/frontend/src/components/Button.tsx)',
      },
    ])
    const store = openSeamStore(s)
    try {
      expect(store.getNodes(['agent-desk:File/frontend/src/components/Button.tsx'])).toEqual([])
      expect(
        store
          .getEdgesOf('agent-desk:Screen/root', 'out')
          .filter((edge) => edge.target.endsWith('/components/Button.tsx')),
      ).toEqual([])
    } finally {
      store.close()
    }
  })
})
