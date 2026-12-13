import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { run } from './index.ts'

const COMMIT = '4f1c2ab9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3'

const fixture = (name: string): string =>
  fileURLToPath(new URL(`../../../test/fixtures/target-registry/${name}`, import.meta.url))

describe('the target registry file links', () => {
  it('contains each Setting in the file its definition was read from', async () => {
    const output = await run({
      targetName: 'nexuus-bot',
      exportDir: fixture('settings'),
      commit: COMMIT,
    })

    expect(output.edges).toEqual([
      {
        id: 'nexuus-bot:File/src/shared/settings.ts|contains|nexuus-bot:Setting/daily_cap',
        source: 'nexuus-bot:File/src/shared/settings.ts',
        target: 'nexuus-bot:Setting/daily_cap',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: ['src/shared/settings.ts:32'],
      },
      {
        id: 'nexuus-bot:File/src/shared/settings.ts|contains|nexuus-bot:Setting/mail_enabled',
        source: 'nexuus-bot:File/src/shared/settings.ts',
        target: 'nexuus-bot:Setting/mail_enabled',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: ['src/shared/settings.ts:30'],
      },
      {
        id: 'nexuus-bot:File/src/shared/settings.ts|contains|nexuus-bot:Setting/semantic_memory',
        source: 'nexuus-bot:File/src/shared/settings.ts',
        target: 'nexuus-bot:Setting/semantic_memory',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: ['src/shared/settings.ts:31'],
      },
    ])
  })
})
