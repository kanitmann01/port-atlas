import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { run } from './index.ts'
import { findPython, runProcess } from './python.ts'
import { cleanupDirs, tempExport, writeFile } from './test-utils.ts'

const dirs: string[] = []
let originalPath: string | undefined

afterEach(cleanupDirs)

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.length = 0
  if (originalPath !== undefined) {
    process.env.PATH = originalPath
    originalPath = undefined
  }
  delete process.env.AGENT_DESK_STUB_LOG
  delete process.env.AGENT_DESK_STUB_OUTPUT
  delete process.env.AGENT_DESK_STUB_EXIT
  delete process.env.AGENT_DESK_STUB_BIG
  delete process.env.AGENT_DESK_STUB_HANG
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

interface Stub {
  logFile: string
  exportDir: string
}

/**
 * A stub `python3` first on the PATH: it records the argv it receives and
 * prints the canned output, standing in for the interpreter at the boundary.
 */
function useStub(output: string, exitCode = 0): Stub {
  const root = tempDir('agent-desk-stub-')
  const stubDir = join(root, 'bin')
  const exportDir = join(root, 'export')
  const logFile = join(root, 'calls.jsonl')
  mkdirSync(stubDir, { recursive: true })
  mkdirSync(join(exportDir, 'src'), { recursive: true })
  writeFileSync(join(exportDir, 'src', 'app.py'), 'TOGGLES = {}\n')
  writeFileSync(
    join(stubDir, 'stub.js'),
    [
      "const { appendFileSync } = require('node:fs')",
      'const argv = process.argv.slice(2)',
      "appendFileSync(process.env.AGENT_DESK_STUB_LOG, JSON.stringify(argv) + '\\n')",
      'if (process.env.AGENT_DESK_STUB_HANG) {',
      '  setInterval(() => {}, 1000)',
      '} else if (process.env.AGENT_DESK_STUB_BIG) {',
      "  const chunk = 'x'.repeat(1024 * 1024)",
      '  let written = 0',
      '  const total = Number(process.env.AGENT_DESK_STUB_BIG)',
      '  const pump = () => {',
      '    while (written < total) {',
      '      written += 1',
      '      if (!process.stdout.write(chunk)) {',
      "        process.stdout.once('drain', pump)",
      '        return',
      '      }',
      '    }',
      '  }',
      '  pump()',
      '} else {',
      "  process.stdout.write(process.env.AGENT_DESK_STUB_OUTPUT ?? '{}')",
      '  process.exit(Number(process.env.AGENT_DESK_STUB_EXIT ?? 0))',
      '}',
      '',
    ].join('\n'),
  )
  if (process.platform === 'win32') {
    writeFileSync(join(stubDir, 'python3.cmd'), '@node "%~dp0stub.js" %*\r\n')
  } else {
    const file = join(stubDir, 'python3')
    writeFileSync(file, '#!/bin/sh\nexec node "$(dirname "$0")/stub.js" "$@"\n')
    chmodSync(file, 0o755)
  }
  originalPath = process.env.PATH
  process.env.PATH = `${stubDir}${delimiter}${originalPath ?? ''}`
  process.env.AGENT_DESK_STUB_LOG = logFile
  process.env.AGENT_DESK_STUB_OUTPUT = output
  process.env.AGENT_DESK_STUB_EXIT = String(exitCode)
  return { logFile, exportDir }
}

/** Each argv the stub interpreter received, in call order. */
function recordedCalls(logFile: string): string[][] {
  if (!existsSync(logFile)) return []
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as string[])
}

describe('the Python interpreter boundary', () => {
  it('runs the AST script with the export as its only argument and reads its JSON', async () => {
    const output = JSON.stringify({
      files: [
        {
          path: 'src/app/routes.py',
          routes: [{ method: 'GET', path: '/canned', handler: '_canned', line: 7 }],
        },
      ],
    })
    const stub = useStub(output)

    const result = await run({ exportDir: stub.exportDir, commit: 'abc1234' })

    const calls = recordedCalls(stub.logFile)
    expect(calls).toHaveLength(1)
    const [argv] = calls
    expect(argv).toHaveLength(3)
    expect(argv?.[0]).toBe('-I')
    expect(argv?.[1]).toMatch(/agent-desk-ast\.py$/)
    expect(argv?.[2]).toBe(stub.exportDir)
    expect(result.nodes.map((n) => [n.id, n.file, n.line])).toEqual([
      ['agent-desk:Action/_canned', 'src/app/routes.py', 7],
      ['agent-desk:Route/GET:/canned', 'src/app/routes.py', 7],
    ])
    expect(result.issues).toEqual([])
  })

  it('reports a failing interpreter as an issue', async () => {
    const stub = useStub('', 3)

    const result = await run({ exportDir: stub.exportDir, commit: 'abc1234' })

    expect(result.issues).toEqual([
      { path: 'agent-desk-ast.py', message: 'The AST script failed with exit code 3' },
    ])
    expect(result.nodes).toEqual([])
  })

  it('reports invalid interpreter output as an issue', async () => {
    const stub = useStub('not json')

    const result = await run({ exportDir: stub.exportDir, commit: 'abc1234' })

    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]?.path).toBe('agent-desk-ast.py')
    expect(result.issues[0]?.message).toMatch(/^The AST script wrote invalid JSON: /)
    expect(result.nodes).toEqual([])
  })

  it('reports an interpreter payload that breaks the JSON contract as an issue', async () => {
    const stub = useStub('{"files": [{"path": 42}]}')

    const result = await run({ exportDir: stub.exportDir, commit: 'abc1234' })

    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]?.path).toBe('agent-desk-ast.py')
    expect(result.issues[0]?.message).toMatch(/^The AST script wrote an invalid payload: /)
    expect(result.nodes).toEqual([])
  })
  it('reports a missing Python interpreter instead of throwing', async () => {
    const exportDir = tempExport()
    writeFile(exportDir, 'src/app/settings.py', 'TOGGLES = {}\n')
    const originalPath = process.env.PATH
    const emptyDir = tempExport()
    process.env.PATH = emptyDir
    try {
      const result = await run({ exportDir, commit: 'abc1234' })

      expect(result.issues).toEqual([
        {
          path: 'python3',
          message:
            'No Python interpreter found on PATH (tried python3 and python); install Python 3 to parse the Python registries',
        },
      ])
      expect(result.nodes).toEqual([])
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  it('stops reading and kills an interpreter that floods its output', async () => {
    const stub = useStub('{}')
    process.env.AGENT_DESK_STUB_BIG = '20'

    const result = await run({ exportDir: stub.exportDir, commit: 'abc1234' })

    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]?.path).toBe('agent-desk-ast.py')
    expect(result.issues[0]?.message).toMatch(
      /^The AST script failed: Output exceeded 16777216 bytes/,
    )
    expect(result.nodes).toEqual([])
  })

  it('kills an interpreter that runs past its timeout', async () => {
    useStub('{}')
    process.env.AGENT_DESK_STUB_HANG = '1'
    const interpreter = findPython()
    expect(interpreter).not.toBeNull()

    await expect(
      runProcess(interpreter ?? 'python3', ['-I', 'script.py'], { timeoutMs: 200 }),
    ).rejects.toThrow(/timed out after 200 ms/)
  })

  it('passes a percent sign in the export path through the command interpreter', async () => {
    const stub = useStub('{}')
    const percentDir = join(stub.exportDir, '%TEMP%')
    writeFile(percentDir, 'app.py', 'TOGGLES = {}\n')

    await run({ exportDir: percentDir, commit: 'abc1234' })

    const calls = recordedCalls(stub.logFile)
    expect(calls[0]?.[2]).toBe(percentDir)
  })
})
