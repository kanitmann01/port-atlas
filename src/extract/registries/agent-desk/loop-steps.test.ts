import { afterEach, describe, expect, it } from 'vitest'
import { run } from './index.ts'
import { cleanupDirs, tempExport, writeFile } from './test-utils.ts'

afterEach(cleanupDirs)

describe('the registered loop steps', () => {
  it('hangs every LoopStep under one agent loop Module', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/loop.py',
      [
        'STEP_ORDER_DESKCHECK = 100',
        'STEPS = []',
        '',
        'def register_step(step):',
        '    STEPS.append(step)',
        '',
        'register_step(Step(name="deskcheck", order=STEP_ORDER_DESKCHECK))',
        'register_step(Step(name="update", order=800))',
        '',
      ].join('\n'),
    )

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(result.nodes).toEqual([
      {
        id: 'agent-desk:LoopStep/deskcheck',
        repo: 'agent-desk',
        kind: 'LoopStep',
        label: 'deskcheck',
        file: 'src/app/loop.py',
        line: 7,
        props: { name: 'deskcheck', order: 100 },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
      {
        id: 'agent-desk:LoopStep/update',
        repo: 'agent-desk',
        kind: 'LoopStep',
        label: 'update',
        file: 'src/app/loop.py',
        line: 8,
        props: { name: 'update', order: 800 },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
      {
        id: 'agent-desk:Module/agent-loop',
        repo: 'agent-desk',
        kind: 'Module',
        label: 'Agent loop',
        file: 'src/app/loop.py',
        line: 7,
        props: {},
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
    ])
    expect(result.edges).toEqual([
      {
        id: 'agent-desk:LoopStep/deskcheck|step_of|agent-desk:Module/agent-loop',
        source: 'agent-desk:LoopStep/deskcheck',
        target: 'agent-desk:Module/agent-loop',
        relation: 'step_of',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/app/loop.py:7'],
      },
      {
        id: 'agent-desk:LoopStep/update|step_of|agent-desk:Module/agent-loop',
        source: 'agent-desk:LoopStep/update',
        target: 'agent-desk:Module/agent-loop',
        relation: 'step_of',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/app/loop.py:8'],
      },
      {
        id: 'agent-desk:Module/agent-loop|contains|agent-desk:LoopStep/deskcheck',
        source: 'agent-desk:Module/agent-loop',
        target: 'agent-desk:LoopStep/deskcheck',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/app/loop.py:7'],
      },
      {
        id: 'agent-desk:Module/agent-loop|contains|agent-desk:LoopStep/update',
        source: 'agent-desk:Module/agent-loop',
        target: 'agent-desk:LoopStep/update',
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/app/loop.py:8'],
      },
    ])
    expect(result.summary.loopSteps).toBe(2)
    expect(result.summary.modules).toBe(1)
  })
})
