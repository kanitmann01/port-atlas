import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EventLog } from './log.ts'

const TIME = '2026-12-11T10:00:00.000Z'

function logPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'atlas-events-')), 'events.jsonl')
}

describe('the event log', () => {
  it('appends one JSON line per event with sorted keys and reads them back in order', () => {
    const path = logPath()
    const log = new EventLog(path)
    log.append({
      kind: 'run.started',
      subjectId: 'run-1',
      actor: 'swarm',
      time: '2026-12-11T10:00:00.000Z',
      after: { task: 'ontology' },
    })
    log.append({
      kind: 'swarm.call',
      subjectId: 'slice-a',
      actor: 'swarm',
      time: '2026-12-11T10:00:05.000Z',
      tokens: { input: 10, output: 5, total: 15 },
    })
    const events = log.read()
    expect(events.map((event) => event.kind)).toEqual(['run.started', 'swarm.call'])
    expect(events[1]?.tokens?.total).toBe(15)
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n')
    expect(Object.keys(JSON.parse(lines[0] ?? '{}'))).toEqual([
      'actor',
      'after',
      'kind',
      'subjectId',
      'time',
    ])
  })

  it('never rewrites what it wrote: a new line is appended after the old ones', () => {
    const path = logPath()
    const log = new EventLog(path)
    log.append({ kind: 'run.started', subjectId: 'run-1', actor: 'swarm', time: TIME })
    const first = readFileSync(path, 'utf8')
    log.append({ kind: 'run.finished', subjectId: 'run-1', actor: 'swarm', time: TIME })
    const second = readFileSync(path, 'utf8')
    expect(second.startsWith(first)).toBe(true)
    expect(second.trimEnd().split('\n')).toHaveLength(2)
  })

  it('reads an absent log as empty and refuses a malformed line', () => {
    const path = logPath()
    expect(new EventLog(path).read()).toEqual([])
    writeFileSync(path, '{"kind":"run.started"}\n')
    expect(() => new EventLog(path).read()).toThrow(/1/)
  })
})
