import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { ExecutableNotFoundError } from '../../core/exec/exec.ts'
import { CACHE_DIR, CONFIG_FILE, initWorkspace, REGISTRY_DIR } from '../../core/workspace/config.ts'
import { originRepository } from '../../extract/git.ts'
import { assertFlags, type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import { type CliIo, cell } from '../render.ts'
import { EXIT_OK } from './shared.ts'

export async function initCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, [
    'source',
    'target',
    'source-name',
    'target-name',
    'owner',
    'substrate',
    'runner',
  ])
  const substrate = stringFlag(parsed, 'substrate')
  if (substrate !== undefined && substrate !== 'graphify' && substrate !== 'graphify-ts') {
    throw new UsageError(
      `Unknown substrate adapter: ${substrate} (expected graphify or graphify-ts)`,
    )
  }
  const { workspace, created, ownerCredential } = await initWorkspace({
    root: io.cwd,
    source: stringFlag(parsed, 'source'),
    target: stringFlag(parsed, 'target'),
    sourceName: stringFlag(parsed, 'source-name'),
    targetName: stringFlag(parsed, 'target-name'),
    owner: stringFlag(parsed, 'owner'),
    substrate,
    runner: stringFlag(parsed, 'runner'),
    readOrigin: async (repositoryPath) => {
      try {
        return await originRepository(repositoryPath, { env: io.env })
      } catch (error) {
        if (error instanceof ExecutableNotFoundError) {
          throw new AtlasError({
            code: ATLAS_CODES.gitMissing,
            message: 'git is not installed or not on PATH',
            why: "init reads each repository's origin remote with git",
            fix: 'Install git from https://git-scm.com and make sure it is on PATH',
            preserved: 'nothing was changed: no workspace files were written',
          })
        }
        throw error
      }
    },
  })
  if (parsed.json) {
    io.stdout(
      JSON.stringify(
        {
          workspace: workspace.root,
          config: CONFIG_FILE,
          registry: REGISTRY_DIR,
          cache: CACHE_DIR,
          created,
          repositories: workspace.config.repositories,
          adapters: workspace.config.adapters,
          runner: workspace.config.runner,
          ...(ownerCredential === undefined
            ? {}
            : {
                ownerCredential,
                identity: { id: 'owner', kind: 'owner', credential: ownerCredential },
              }),
        },
        null,
        2,
      ),
    )
  } else {
    const lines = [
      `workspace  ${workspace.root}`,
      `config     ${CONFIG_FILE}${created ? '' : ' (kept the existing configuration)'}`,
      `registry   ${REGISTRY_DIR}`,
      `cache      ${CACHE_DIR} (ignored)`,
    ]
    for (const repository of workspace.config.repositories) {
      lines.push(
        `${cell(repository.role, 7)} ${cell(repository.name, 14)} -> ${repository.path} (${repository.github.owner}/${repository.github.name})`,
      )
    }
    lines.push(`substrate  ${workspace.config.adapters.substrate}`)
    lines.push(`runner     ${workspace.config.runner}`)
    io.stdout(lines.join('\n'))
  }
  return EXIT_OK
}
