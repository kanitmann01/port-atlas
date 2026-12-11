import { describe, expect, it } from 'vitest'
import { SWARM_ENV_ALLOWLIST, swarmEnvironment } from './env.ts'

describe('the swarm environment', () => {
  it('keeps the allowlist and drops everything else, PWD and secrets included', () => {
    const env = swarmEnvironment({
      PATH: 'C:/tools',
      PATHEXT: '.EXE;.CMD',
      HOME: '/home/owner',
      USERPROFILE: 'C:/Users/owner',
      OPENCODE_API_KEY: 'key',
      PWD: '/somewhere',
      ATLAS_SECRET_TOKEN: 'secret',
      ANTHROPIC_API_KEY: 'other-provider',
      SOURCE_REPO: 'C:/repos/agent-desk',
      prompt: '$p$g',
    })
    expect(env).toEqual({
      PATH: 'C:/tools',
      PATHEXT: '.EXE;.CMD',
      HOME: '/home/owner',
      USERPROFILE: 'C:/Users/owner',
      OPENCODE_API_KEY: 'key',
    })
    // The allowlist itself never grows a shell variable or a path-bearing name.
    expect(SWARM_ENV_ALLOWLIST as readonly string[]).not.toContain('PWD')
    expect(SWARM_ENV_ALLOWLIST as readonly string[]).not.toContain('ATLAS_SECRET_TOKEN')
  })
})
