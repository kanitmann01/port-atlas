import { z } from 'zod'
import { tokenUsageSchema } from '../core/events/log.ts'

/**
 * The events a Runner yields, and the only ones: a run starts, the agent
 * speaks, usage is counted, and it ends with a result or an error. Every
 * event is validated at the boundary (the CLI's output is untrusted).
 */
export const runnerEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('started'), runner: z.string().min(1) }),
  z.object({ type: z.literal('message'), text: z.string() }),
  z.object({ type: z.literal('usage'), tokens: tokenUsageSchema }),
  z.object({
    type: z.literal('result'),
    /** The agent's whole final text, which a task then validates as its answer. */
    text: z.string(),
    tokens: tokenUsageSchema.optional(),
  }),
  z.object({
    type: z.literal('error'),
    message: z.string().min(1),
    /** A short machine-readable reason, e.g. `timeout` or `exit`. */
    code: z.string().optional(),
  }),
])
export type RunnerEvent = z.infer<typeof runnerEventSchema>

/** One slice's prompt, already serialized: the only thing the CLI reads. */
export interface RunnerBundle {
  content: string
  /** File name used when the bundle travels as a file in the run folder. */
  fileName: string
}

export interface RunnerOptions {
  /** The run folder: every swarm process runs here, never in a repository. */
  cwd: string
  model?: string | undefined
  timeoutMs?: number | undefined
  /** Cancel, like `Runner.cancel()`: cooperative, keeps what completed. */
  signal?: AbortSignal | undefined
}

/**
 * One adapter over one coding-agent CLI. The swarm module is the only code
 * that invokes a runner CLI, and it only ever sees this interface.
 */
export interface Runner {
  readonly name: string
  /** Is the CLI available on this machine? */
  detect(): Promise<boolean>
  /** Run one bundle and yield validated events until the CLI ends. */
  run(bundle: RunnerBundle, options: RunnerOptions): AsyncIterable<RunnerEvent>
  /** Stop the CLI of the current run; later runs of this instance start fresh. */
  cancel(): void
}

/** The default limit for one CLI invocation; adapters kill the process after it. */
export const DEFAULT_RUNNER_TIMEOUT_MS = 10 * 60 * 1000
