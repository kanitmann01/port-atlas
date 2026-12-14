/**
 * Exact parsers for git's path-bearing output in porting code (issue #186).
 *
 * Plain `git status --porcelain` and `git diff --name-only` C-quote paths
 * containing bytes outside ASCII (for example `src/naïve.ts` prints as
 * `"src/na\303\257ve.ts"`), so splitting that text both minted quoted
 * phantom paths and lost the exact name. The `-z` forms emit raw,
 * NUL-terminated paths instead; these helpers parse those records and
 * render the line-shaped status the plan, events and snapshots carry.
 */
export interface GitStatusEntry {
  /** Two-letter XY status code, e.g. `??`, ` M`, `R `, as git reports it. */
  code: string
  /** Repo-relative path; for a rename or copy this is the new path. */
  path: string
  /** Original path of a rename or copy, when git emits one. */
  from?: string
}

/** Parse `git status --porcelain -z --untracked-files=all` output. */
export function parsePorcelainZ(output: string): GitStatusEntry[] {
  const entries: GitStatusEntry[] = []
  const fields = output.split('\0')
  let index = 0
  while (index < fields.length) {
    const field = fields[index] ?? ''
    index += 1
    if (field === '') continue
    const code = field.slice(0, 2)
    const path = field.slice(3)
    const renamedOrCopied = code.includes('R') || code.includes('C')
    let from: string | undefined
    if (renamedOrCopied) {
      from = fields[index] ?? ''
      index += 1
    }
    entries.push({ code, path, ...(from === undefined ? {} : { from }) })
  }
  return entries
}

/** One stable status line per entry, keeping exact paths and the old `old -> new` rename shape. */
export function statusEntryLine(entry: GitStatusEntry): string {
  const body = entry.from === undefined ? entry.path : `${entry.from} -> ${entry.path}`
  return `${entry.code} ${body}`
}

/** Line-shaped status lines from `git status --porcelain -z` output; paths stay exact. */
export function statusLinesFromPorcelainZ(output: string): string[] {
  return parsePorcelainZ(output).map(statusEntryLine)
}

/** Changed paths from `git status --porcelain -z` output (new path for renames). */
export function statusPathsFromPorcelainZ(output: string): string[] {
  return parsePorcelainZ(output).map((entry) => entry.path)
}

/** Parse NUL-terminated path lists from `git diff --name-only -z` or `git ls-files -z`. */
export function parseNulPaths(output: string): string[] {
  return output.split('\0').filter((path) => path !== '')
}
