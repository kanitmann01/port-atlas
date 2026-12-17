import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { ensureIdentityStore } from '../../core/identity/store.ts'
import { loadWorkspace } from '../../core/workspace/config.ts'
import { buildGraph } from '../../extract/build.ts'
import { statusReport } from '../../extract/status.ts'
import { SERVER_CODES } from '../../server/codes.ts'
import { consoleFreshness } from '../../server/console-freshness.ts'
import { defaultConsoleDir, packageVersion } from '../../server/paths.ts'
import { type RunningServer, type StartServerOptions, startServer } from '../../server/serve.ts'
import { assertFlags, type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

/** Start the console server, turning a busy port into a coded error. */
async function startConsole(options: StartServerOptions): Promise<RunningServer> {
  try {
    return await startServer(options)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    throw new AtlasError({
      code: ATLAS_CODES.portInUse,
      message: `Port ${options.port} is already in use`,
      why: 'Another process is listening on that port',
      fix: 'Run atlas serve --port <another port>, or stop the process using it',
      preserved: 'No server was started; the process on that port is untouched',
    })
  }
}

export async function serveCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, ['port'])
  const portText = stringFlag(parsed, 'port')
  let port = 0
  if (portText !== undefined) {
    if (!/^\d+$/.test(portText) || Number(portText) > 65535) {
      throw new UsageError(`--port must be a number from 0 to 65535, got ${portText}`)
    }
    port = Number(portText)
  }
  const workspace = loadWorkspace(io.cwd)
  const identity = ensureIdentityStore(workspace.registryDir, {
    evidence: 'atlas serve ensured the workspace identity store',
  })
  const consoleDir = defaultConsoleDir()
  if (!existsSync(join(consoleDir, 'index.html'))) {
    throw new AtlasError({
      code: SERVER_CODES.consoleMissing,
      message: 'The console is not built',
      why: `${consoleDir} has no index.html`,
      fix: 'Run pnpm build in the Port Atlas folder, then run atlas serve again',
    })
  }
  if (consoleFreshness(consoleDir, join(consoleDir, '..')) === 'stale') {
    throw new AtlasError({
      code: SERVER_CODES.consoleStale,
      message: 'The built console is out of date',
      why: `${consoleDir} does not match the console sources and built assets in this tree (its build stamp is missing or stale), so serving it would show an old console`,
      fix: 'Run pnpm build in the Port Atlas folder, then run atlas serve again',
    })
  }
  const running = await startConsole({
    workspace,
    version: packageVersion(),
    port,
    env: io.env,
    status: () => statusReport(workspace, { env: io.env }),
    runBuild: (onProgress, signal) => buildGraph({ workspace, env: io.env, onProgress, signal }),
  })
  if (parsed.json) {
    io.stdout(
      JSON.stringify(
        {
          url: running.url,
          host: '127.0.0.1',
          port: running.port,
          ...(identity.ownerCredential === undefined
            ? {}
            : {
                ownerCredential: identity.ownerCredential,
                identity: { id: 'owner', kind: 'owner', credential: identity.ownerCredential },
              }),
        },
        null,
        2,
      ),
    )
  } else {
    io.stdout(`console  ${running.url}`)
    if (identity.ownerCredential !== undefined) {
      io.stdout(
        `identity owner credential ${identity.ownerCredential} (shown once; pass it with --identity-credential or ATLAS_IDENTITY_CREDENTIAL)`,
      )
    }
    io.stdout('Press Ctrl+C to stop.')
  }
  await new Promise<void>((resolveStop) => {
    const stop = (): void => {
      void running.close().finally(() => resolveStop())
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  return EXIT_OK
}
