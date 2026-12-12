/**
 * The command line: argv in, exit code and output out. Every command answers
 * with text, or with JSON when --json is given; every error carries a code.
 */
export { runCli } from './commands/dispatch.ts'
export { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from './commands/shared.ts'
