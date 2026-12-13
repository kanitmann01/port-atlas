import { afterEach, describe, expect, it } from 'vitest'
import { run } from './index.ts'
import { cleanupDirs, tempExport, writeFile } from './test-utils.ts'

afterEach(cleanupDirs)

describe('the settings registries', () => {
  it('emits a Setting per feature toggle with its default', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/settings.py',
      [
        'TOGGLES = {',
        '    "mail_enabled": False,  # off until the user turns it on',
        '    "memory_capture": True,',
        '}',
        '',
      ].join('\n'),
    )

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(result.nodes).toEqual([
      {
        id: 'agent-desk:Setting/mail_enabled',
        repo: 'agent-desk',
        kind: 'Setting',
        label: 'mail_enabled',
        file: 'src/app/settings.py',
        line: 2,
        props: { key: 'mail_enabled', type: 'toggle', default: false },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
      {
        id: 'agent-desk:Setting/memory_capture',
        repo: 'agent-desk',
        kind: 'Setting',
        label: 'memory_capture',
        file: 'src/app/settings.py',
        line: 3,
        props: { key: 'memory_capture', type: 'toggle', default: true },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
    ])
    expect(result.summary.settings).toBe(2)
  })

  it('emits a text Setting per text key, resolving a module constant', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/settings.py',
      [
        'EMBEDDINGS_MODEL_DEFAULT = "text-embedding-3-small"',
        'TEXT_KEYS = {',
        '    "mail_folder": "",',
        '    "embeddings_model": EMBEDDINGS_MODEL_DEFAULT,',
        '}',
        '',
      ].join('\n'),
    )

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(result.nodes).toEqual([
      {
        id: 'agent-desk:Setting/embeddings_model',
        repo: 'agent-desk',
        kind: 'Setting',
        label: 'embeddings_model',
        file: 'src/app/settings.py',
        line: 4,
        props: { key: 'embeddings_model', type: 'text', default: 'text-embedding-3-small' },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
      {
        id: 'agent-desk:Setting/mail_folder',
        repo: 'agent-desk',
        kind: 'Setting',
        label: 'mail_folder',
        file: 'src/app/settings.py',
        line: 3,
        props: { key: 'mail_folder', type: 'text', default: '' },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
    ])
  })

  it('emits a Preference per choice list with its options', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/settings.py',
      [
        'CHOICES = {',
        '    "daily_cap": [3, 1, 0],  # notifications per day',
        '    "agent_loop_minutes": [60, 30, 240, 0],',
        '}',
        '',
      ].join('\n'),
    )

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(result.nodes).toEqual([
      {
        id: 'agent-desk:Preference/agent_loop_minutes',
        repo: 'agent-desk',
        kind: 'Preference',
        label: 'agent_loop_minutes',
        file: 'src/app/settings.py',
        line: 3,
        props: { key: 'agent_loop_minutes', options: [60, 30, 240, 0] },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
      {
        id: 'agent-desk:Preference/daily_cap',
        repo: 'agent-desk',
        kind: 'Preference',
        label: 'daily_cap',
        file: 'src/app/settings.py',
        line: 2,
        props: { key: 'daily_cap', options: [3, 1, 0] },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
    ])
    expect(result.summary.preferences).toBe(2)
  })

  it('contains each setting and preference in the file it was read from', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/nexuusbot/settings.py',
      [
        'TOGGLES = {',
        '    "mail_enabled": False,',
        '}',
        'CHOICES = {',
        '    "daily_cap": [3, 1, 0],',
        '}',
        '',
      ].join('\n'),
    )

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(result.edges).toEqual([
      {
        id: 'agent-desk:File/src/nexuusbot/settings.py|contains|agent-desk:Preference/daily_cap',
        source: 'agent-desk:File/src/nexuusbot/settings.py',
        target: 'agent-desk:Preference/daily_cap',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/nexuusbot/settings.py:5'],
      },
      {
        id: 'agent-desk:File/src/nexuusbot/settings.py|contains|agent-desk:Setting/mail_enabled',
        source: 'agent-desk:File/src/nexuusbot/settings.py',
        target: 'agent-desk:Setting/mail_enabled',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/nexuusbot/settings.py:2'],
      },
    ])
  })
})
