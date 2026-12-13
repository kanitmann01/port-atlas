import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addChecklistEntry, loadChecklistRecord } from '../core/checklist/store.ts'
import { REGISTRY_DIR } from '../core/workspace/config.ts'
import { createSeam, parseJson, runAsProcess, runInProcess, type Seam } from './seam.test-utils.ts'

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

function walk(dir: string, base = dir): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (name.name === '.git') continue
    const path = join(dir, name.name)
    if (name.isDirectory()) out.push(...walk(path, base))
    else
      out.push(
        path
          .slice(base.length + 1)
          .split('\\')
          .join('/'),
      )
  }
  return out.sort()
}

interface DriftJson {
  drift: boolean
  differingIds: string[]
  path: string
}

describe('atlas publish-checklist and pull-checklist (real process, throwaway target)', {
  timeout: 60_000,
}, () => {
  it('publishes only the configured path, pulls ticks only, and reports drift ids', async () => {
    const s = seam()
    const init = await runInProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--owner',
      'acme',
      '--json',
    ])
    expect(init.code, init.stderr).toBe(0)
    const registryDir = join(s.workspace, REGISTRY_DIR)
    addChecklistEntry({ registryDir, title: 'First requirement' })
    addChecklistEntry({ registryDir, title: 'Second requirement' })
    const targetBefore = walk(s.target)
    const otherBefore = new Map(
      targetBefore.map((name) => [name, readFileSync(join(s.target, name), 'utf8')]),
    )

    const published = runAsProcess(s, ['publish-checklist', '--json'])
    expect(published.code, published.stderr).toBe(0)
    expect(parseJson<{ path: string; entries: number }>(published)).toEqual({
      path: 'docs/port-checklist.md',
      entries: 2,
    })
    expect(walk(s.target)).toEqual([...targetBefore, 'docs/port-checklist.md'].sort())
    for (const [name, content] of otherBefore) {
      expect(readFileSync(join(s.target, name), 'utf8'), name).toBe(content)
    }

    // Hand-tick one box in the published file, then pull.
    const publishedPath = join(s.target, 'docs', 'port-checklist.md')
    writeFileSync(
      publishedPath,
      readFileSync(publishedPath, 'utf8').replace(
        '- [ ] First requirement',
        '- [x] First requirement',
      ),
    )
    const pulled = runAsProcess(s, ['pull-checklist', '--json'])
    expect(pulled.code, pulled.stderr).toBe(0)
    expect(parseJson<{ importedIds: string[] }>(pulled).importedIds).toEqual(['first-requirement'])
    expect(
      loadChecklistRecord(registryDir).entries.find((e) => e.id === 'first-requirement')?.status,
    ).toBe('done')

    // Untick by hand and pull again: no change at all.
    writeFileSync(
      publishedPath,
      readFileSync(publishedPath, 'utf8').replace(
        '- [x] First requirement',
        '- [ ] First requirement',
      ),
    )
    const before = readFileSync(join(registryDir, 'checklist.json'), 'utf8')
    const pulledAgain = runAsProcess(s, ['pull-checklist', '--json'])
    expect(pulledAgain.code, pulledAgain.stderr).toBe(0)
    expect(parseJson<{ importedIds: string[] }>(pulledAgain).importedIds).toEqual([])
    expect(readFileSync(join(registryDir, 'checklist.json'), 'utf8')).toBe(before)

    // Check mode reports the drifted id and exits 1, writing nothing.
    const checked = runAsProcess(s, ['publish-checklist', '--check', '--json'])
    expect(checked.code).toBe(1)
    expect(parseJson<DriftJson>(checked).differingIds).toEqual(['first-requirement'])
    expect(readFileSync(join(registryDir, 'checklist.json'), 'utf8')).toBe(before)

    // atlas status carries checklist progress.
    const status = runAsProcess(s, ['status', '--json'])
    expect(status.code, status.stderr).toBe(0)
    expect(parseJson<{ checklist: { done: number; total: number } }>(status).checklist).toEqual({
      done: 1,
      total: 2,
    })
  }, 60000)

  it('honours a configured checklist path from workspace settings', async () => {
    const s = seam()
    const init = await runInProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--owner',
      'acme',
    ])
    expect(init.code, init.stderr).toBe(0)
    const configPath = join(s.workspace, 'atlas.config.json')
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
    config.checklist = { path: 'docs/custom-checklist.md' }
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
    addChecklistEntry({ registryDir: join(s.workspace, REGISTRY_DIR), title: 'Only requirement' })

    const published = runAsProcess(s, ['publish-checklist', '--json'])
    expect(published.code, published.stderr).toBe(0)
    expect(parseJson<{ path: string }>(published).path).toBe('docs/custom-checklist.md')
    expect(readFileSync(join(s.target, 'docs', 'custom-checklist.md'), 'utf8')).toContain(
      'Only requirement',
    )
  }, 60000)
})
