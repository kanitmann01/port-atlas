import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { serve } from '@hono/node-server'
import type { JobBuildHandler, JobSyncHandler } from '../core/jobs/runner.ts'
import type { Workspace } from '../core/workspace/config.ts'
import { createServerApp, type ServerApp } from './app.ts'
import type { StatusView } from './context.ts'

export interface StartServerOptions {
  workspace: Workspace
  version: string
  status: () => Promise<StatusView>
  runBuild?: JobBuildHandler | undefined
  /** The sync a job runs; the server wires the real tracker sync when omitted. */
  runSync?: JobSyncHandler | undefined
  /** Ephemeral when omitted. */
  port?: number | undefined
  env?: NodeJS.ProcessEnv | undefined
  consoleDir?: string | undefined
}

export interface RunningServer {
  port: number
  /** The handshake URL, carrying the one-time token. */
  url: string
  app: ServerApp
  close(): Promise<void>
}

/**
 * Bind the console server to 127.0.0.1 and nothing else, on an ephemeral port
 * unless one is given, and return the handshake URL.
 */
export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const app = createServerApp({
    workspace: options.workspace,
    version: options.version,
    status: options.status,
    runBuild: options.runBuild,
    ...(options.runSync === undefined ? {} : { runSync: options.runSync }),
    env: options.env,
    ...(options.consoleDir === undefined ? {} : { consoleDir: options.consoleDir }),
  })
  const server = await new Promise<Server>((resolveServer, reject) => {
    const httpServer = serve(
      {
        fetch: app.app.fetch,
        hostname: '127.0.0.1',
        port: options.port ?? 0,
      },
      (info) => {
        app.setPort(info.port)
        resolveServer(httpServer as unknown as Server)
      },
    ) as unknown as Server
    httpServer.once('error', reject)
  })
  const address = server.address() as AddressInfo
  const port = address.port
  return {
    port,
    url: `http://127.0.0.1:${port}/#token=${app.session.token ?? ''}`,
    app,
    close() {
      return new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections()
        app.close()
      })
    },
  }
}
