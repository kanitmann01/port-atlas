/** The rest of the error anatomy a usage error may carry. */
export interface UsageErrorDetails {
  why?: string
  fix?: string
  preserved?: string
}

/** A bad command line: reported with the usage text and exit code 2. */
export class UsageError extends Error {
  readonly why: string | undefined
  readonly fix: string | undefined
  readonly preserved: string | undefined

  constructor(message: string, details: UsageErrorDetails = {}) {
    super(message)
    this.name = 'UsageError'
    this.why = details.why
    this.fix = details.fix
    this.preserved = details.preserved
  }
}

export interface ParsedArgs {
  command: string | null
  flags: Map<string, string | true>
  /** Every value of each repeatable flag, in command-line order. */
  repeated: Map<string, string[]>
  positionals: string[]
  json: boolean
  help: boolean
}

export interface ParseOptions {
  /** Flags that take a value; every other long flag is a switch. */
  valueFlags?: readonly string[]
  /** Value flags that may appear more than once; all their values are kept. */
  repeatableFlags?: readonly string[]
}

/**
 * Parse the command line: the first bare word is the command, `--name value`
 * and `--name=value` set flags, `--name` alone is a switch, `-h` is help.
 * A repeatable flag keeps every value in `repeated`; `flags` holds its last.
 */
export function parseArgs(argv: readonly string[], options: ParseOptions = {}): ParsedArgs {
  const valueFlags = new Set(options.valueFlags ?? [])
  const repeatable = new Set(options.repeatableFlags ?? [])
  const flags = new Map<string, string | true>()
  const repeated = new Map<string, string[]>()
  const positionals: string[] = []
  let command: string | null = null

  const setValue = (name: string, value: string): void => {
    flags.set(name, value)
    if (!repeatable.has(name)) return
    const values = repeated.get(name)
    if (values === undefined) repeated.set(name, [value])
    else values.push(value)
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) continue
    if (arg === '-h') {
      flags.set('help', true)
    } else if (arg.startsWith('--')) {
      const equals = arg.indexOf('=')
      const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals)
      if (name === '') throw new UsageError(`Empty flag: ${arg}`)
      // A repeatable flag is the one legitimate exception to "given twice".
      if (flags.has(name) && !repeatable.has(name)) {
        throw new UsageError(`Flag --${name} given twice`)
      }
      if (equals !== -1) {
        if (!valueFlags.has(name)) throw new UsageError(`Flag --${name} does not take a value`)
        setValue(name, arg.slice(equals + 1))
      } else if (valueFlags.has(name)) {
        const value = argv[index + 1]
        if (value === undefined || value.startsWith('--')) {
          throw new UsageError(`Flag --${name} needs a value`)
        }
        setValue(name, value)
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
    repeated,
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
