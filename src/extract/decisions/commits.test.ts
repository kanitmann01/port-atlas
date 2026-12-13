import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupTempDirs,
  commitAll,
  commitRepo,
  copyGoldenExport,
  exportsOf,
  git,
  gitOf,
  PIN,
  tempDir,
  writeDecisionsLog,
} from '../../testing/decisions-fixture.ts'
import { extractDecisions } from './index.ts'

afterEach(cleanupTempDirs)

describe('commit expansion', () => {
  it('expands a cited commit into decided_by edges for the files it touched', async () => {
    const file = 'src/main/plugins/render.ts'
    const { repoDir, sha } = commitRepo(file)
    const exportDir = copyGoldenExport()
    writeFileSync(
      join(exportDir, 'docs/engagement/decisions.md'),
      [
        '| # | Date | Decision | Why |',
        '|---|---|---|---|',
        `| D9 | 2026-12-08 | Recorded in ${sha}. | why |`,
        '',
      ].join('\n'),
    )

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      git: gitOf({ 'nexuus-bot': repoDir }),
      commit: PIN,
    })

    expect(result.edges).toContainEqual({
      id: `decided_by|nexuus-bot:File/${file}|shared:Decision/D9`,
      source: `nexuus-bot:File/${file}`,
      target: 'shared:Decision/D9',
      relation: 'decided_by',
      props: { citation: 'docs/engagement/decisions.md:3', commits: [sha] },
      provenance: 'parsed',
    })
    expect(result.summary.resolvedCommits).toBe(1)
  })

  it('records a commit-touched file missing from the export as an issue', async () => {
    const { repoDir, sha } = commitRepo('src/removed/gone.ts')
    const exportDir = copyGoldenExport()
    writeFileSync(
      join(exportDir, 'docs/engagement/decisions.md'),
      [
        '| # | Date | Decision | Why |',
        '|---|---|---|---|',
        `| D9 | 2026-12-08 | Recorded in ${sha}. | why |`,
        '',
      ].join('\n'),
    )

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      git: gitOf({ 'nexuus-bot': repoDir }),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/decisions.md',
      line: 3,
      message: `Commit ${sha} touches src/removed/gone.ts, which is not in the export`,
    })
    expect(result.edges.some((edge) => edge.relation === 'decided_by')).toBe(false)
    expect(result.summary.missingCommitFiles).toBe(1)
  })

  it('reads document content from the export, never from the live repository', async () => {
    const { repoDir } = commitRepo('src/main/plugins/render.ts')
    mkdirSync(join(repoDir, 'docs/engagement'), { recursive: true })
    writeFileSync(
      join(repoDir, 'docs/engagement/decisions.md'),
      '| # | Date | Decision | Why |\n|---|---|---|---|\n| DTRAP | 2026-12-08 | trap | trap |\n',
    )

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: copyGoldenExport(),
      git: gitOf({ 'nexuus-bot': repoDir }),
      commit: PIN,
    })

    expect(result.nodes.some((node) => node.id === 'shared:Decision/DTRAP')).toBe(false)
    expect(result.nodes.some((node) => node.id === 'shared:Decision/D1')).toBe(true)
  })

  it('records a commit id that neither repository can resolve as an issue', async () => {
    const { repoDir } = commitRepo('src/main/plugins/render.ts')
    const exportDir = copyGoldenExport()
    writeDecisionsLog(exportDir, [
      '| D9 | 2026-12-08 | Fixed in deadbee. | why |',
      '| D10 | 2026-12-08 | Also deadbee. | why |',
    ])

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      git: gitOf({ 'nexuus-bot': repoDir }),
      commit: PIN,
    })

    // Two mentions of one id: both counts are reported, neither is guessed.
    expect(result.summary.unresolvedCommits).toBe(2)
    expect(result.summary.unresolvedCommitIds).toBe(1)
    expect(result.issues).toContainEqual({
      path: 'docs/engagement/decisions.md',
      line: 3,
      message:
        'Unresolved commit id: deadbee (not found in the local clone of nexuus-bot; it may exist on GitHub)',
    })
    expect(result.edges.some((edge) => edge.relation === 'decided_by')).toBe(false)
  })

  it('resolves a cited commit in the source repository when the target lacks it', async () => {
    const target = commitRepo('src/main/plugins/render.ts')
    const source = commitRepo('frontend/src/face/sheet.tsx')
    const exportDir = copyGoldenExport()
    writeDecisionsLog(exportDir, [`| D9 | 2026-12-08 | Ported in ${source.sha}. | why |`])

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      git: gitOf({ 'nexuus-bot': target.repoDir, 'agent-desk': source.repoDir }),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.edges).toContainEqual({
      id: 'decided_by|agent-desk:File/frontend/src/face/sheet.tsx|shared:Decision/D9',
      source: 'agent-desk:File/frontend/src/face/sheet.tsx',
      target: 'shared:Decision/D9',
      relation: 'decided_by',
      props: { citation: 'docs/engagement/decisions.md:3', commits: [source.sha] },
      provenance: 'parsed',
    })
    expect(result.summary.resolvedCommits).toBe(1)
  })

  it('prefers the target repository when a commit is in both', async () => {
    const target = commitRepo('src/main/plugins/render.ts')
    const sourceDir = tempDir()
    git(sourceDir, 'clone', '-q', target.repoDir, '.')
    const exportDir = copyGoldenExport()
    writeDecisionsLog(exportDir, [`| D9 | 2026-12-08 | Ported in ${target.sha}. | why |`])

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      git: gitOf({ 'nexuus-bot': target.repoDir, 'agent-desk': sourceDir }),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges
        .filter((edge) => edge.target === 'shared:Decision/D9')
        .map((edge) => edge.source),
    ).toEqual(['nexuus-bot:File/src/main/plugins/render.ts'])
  })

  it('records a diff-tree failure after a resolved commit as an issue', async () => {
    const { repoDir, sha } = commitRepo('src/main/plugins/render.ts')
    // Remove the commit's tree object: the commit still resolves, listing fails.
    const tree = git(repoDir, 'cat-file', '-p', sha).split('\n')[0]?.split(' ')[1] ?? ''
    rmSync(join(repoDir, '.git', 'objects', tree.slice(0, 2), tree.slice(2)))
    const exportDir = copyGoldenExport()
    writeDecisionsLog(exportDir, [`| D9 | 2026-12-08 | Ported in ${sha}. | why |`])

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      git: gitOf({ 'nexuus-bot': repoDir }),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/decisions.md',
      line: 3,
      message: `Could not list the files of commit ${sha}`,
    })
    expect(result.summary.failedCommitListings).toBe(1)
  })

  it('expands a merge commit against its first parent only', async () => {
    const repoDir = tempDir()
    git(repoDir, 'init', '-q', '-b', 'main')
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    writeFileSync(join(repoDir, 'src/base.ts'), 'base\n')
    commitAll(repoDir, 'base')
    git(repoDir, 'checkout', '-q', '-b', 'side')
    writeFileSync(join(repoDir, 'src/side.ts'), 'side\n')
    commitAll(repoDir, 'side')
    git(repoDir, 'checkout', '-q', 'main')
    writeFileSync(join(repoDir, 'src/main.ts'), 'main\n')
    commitAll(repoDir, 'main')
    git(
      repoDir,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      'merge',
      '-q',
      '--no-ff',
      '-m',
      'merge side',
      'side',
    )
    const merge = git(repoDir, 'rev-parse', 'HEAD').trim()

    const exportDir = copyGoldenExport()
    mkdirSync(join(exportDir, 'src'), { recursive: true })
    writeFileSync(join(exportDir, 'src/side.ts'), 'side\n')
    writeFileSync(join(exportDir, 'src/main.ts'), 'main\n')
    writeDecisionsLog(exportDir, [`| D9 | 2026-12-08 | Merged in ${merge}. | why |`])

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      git: gitOf({ 'nexuus-bot': repoDir }),
      commit: PIN,
    })

    expect(
      result.edges.filter((edge) => edge.relation === 'decided_by').map((edge) => edge.source),
    ).toEqual(['nexuus-bot:File/src/side.ts'])
  })
})
