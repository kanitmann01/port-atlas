/** A bad command line: reported with the usage text and exit code 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

export interface ParsedArgs {
  command: string | null
  flags: Map<string, string | true>
  positionals: string[]
  json: boolean
  help: boolean
}

export interface ParseOptions {
  /** Flags that take a value; every other long flag is a switch. */
  valueFlags?: readonly string[]
}

/**
 * Parse the command line: the first bare word is the command, `--name value`
 * and `--name=value` set flags, `--name` alone is a switch, `-h` is help.
 */
export function parseArgs(argv: readonly string[], options: ParseOptions = {}): ParsedArgs {
  const valueFlags = new Set(options.valueFlags ?? [])
  const flags = new Map<string, string | true>()
  const positionals: string[] = []
  let command: string | null = null

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) continue
    if (arg === '-h') {
      flags.set('help', true)
    } else if (arg.startsWith('--')) {
      const equals = arg.indexOf('=')
      const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals)
      if (name === '') throw new UsageError(`Empty flag: ${arg}`)
      if (flags.has(name)) throw new UsageError(`Flag --${name} given twice`)
      if (equals !== -1) {
        if (!valueFlags.has(name)) throw new UsageError(`Flag --${name} does not take a value`)
        flags.set(name, arg.slice(equals + 1))
      } else if (valueFlags.has(name)) {
        const value = argv[index + 1]
        if (value === undefined || value.startsWith('--')) {
          throw new UsageError(`Flag --${name} needs a value`)
        }
        flags.set(name, value)
        index += 1
      } else {
        flags.set(name, true)
      }
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new UsageError(`Unknown flag: ${arg}`)
    } else if (command === null) {
      command = arg
    } else {
      positionals.push(arg)
    }
  }

  return {
    command,
    flags,
    positionals,
    json: flags.get('json') === true,
    help: flags.get('help') === true,
  }
}

/** Reject flags a command does not take (json and help are always allowed). */
export function assertFlags(parsed: ParsedArgs, allowed: readonly string[]): void {
  for (const name of parsed.flags.keys()) {
    if (name === 'json' || name === 'help') continue
    if (!allowed.includes(name))
      throw new UsageError(`Unknown flag for ${parsed.command}: --${name}`)
  }
  if (parsed.positionals.length > 0) {
    throw new UsageError(`Unexpected argument: ${parsed.positionals[0]}`)
  }
}

export function stringFlag(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags.get(name)
  return typeof value === 'string' ? value : undefined
}
