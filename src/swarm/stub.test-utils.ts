import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

export interface StubCall {
  argv: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  stdin: string
}

export interface RunnerStub {
  dir: string
  /** Log of every invocation, in order. */
  calls(): StubCall[]
  /** PATH with the stub first, then the real PATH so the stub can find node. */
  env: NodeJS.ProcessEnv
}

export interface RunnerStubOptions {
  /** Executable names to provide; default `['opencode']`. */
  names?: readonly string[]
  /** Where to write the stub; default a fresh temporary directory. */
  dir?: string
  /**
   * JavaScript the stub runs after recording its call, with `argv`, `stdin`
   * and `record` in scope. Default: print nothing and exit 0.
   */
  behaviour?: string
}

/**
 * A stub coding-agent CLI: an executable that records its argv, working
 * directory, environment and stdin, then runs the test's behaviour. On
 * Windows it is a `.cmd` shim so spawning exercises the same PATHEXT path a
 * real tool does.
 */
export function createRunnerStub(options: RunnerStubOptions = {}): RunnerStub {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'atlas-runner-stub-'))
  const logPath = join(dir, 'calls.jsonl')
  const source = `#!/usr/bin/env node
const fs = require('node:fs')
const logPath = ${JSON.stringify(logPath)}
const argv = process.argv.slice(2)
let stdin = ''
try { stdin = fs.readFileSync(0, 'utf8') } catch {}
const record = { argv, cwd: process.cwd(), env: process.env, stdin }
fs.appendFileSync(logPath, JSON.stringify(record) + '\\n')
${options.behaviour ?? ''}
`
  writeFileSync(join(dir, 'stub.js'), source)
  for (const name of options.names ?? ['opencode']) {
    if (process.platform === 'win32') {
      // A real npm install ships all three: the extensionless shell shim, the
      // .cmd shim and the .ps1 shim. Windows can only spawn the latter two.
      writeFileSync(join(dir, name), '#!/bin/sh\nexec node "$(dirname "$0")/stub.js" "$@"\n')
      writeFileSync(join(dir, `${name}.cmd`), `@node "%~dp0stub.js" %*\r\n`)
      writeFileSync(join(dir, `${name}.ps1`), 'node "$PSScriptRoot\\stub.js" $args\r\n')
    } else {
      const file = join(dir, name)
      writeFileSync(file, '#!/bin/sh\nexec node "$(dirname "$0")/stub.js" "$@"\n')
      chmodSync(file, 0o755)
    }
  }
  return {
    dir,
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` },
    calls: () =>
      readFileSync(logPath, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as StubCall),
  }
}
