/**
 * The module area of a node's file: its directory cut to the first two path
 * segments (`agent_desk/gui/main.py` is `agent_desk/gui`, `src/app.ts` is
 * `src`), or `(root)` for a file at the export root. Deterministic by design.
 * Shared by swarm planning (slice scopes) and migration unit derivation
 * (ticket #146-review), which must agree on what one module is.
 */
export function moduleArea(file: string): string {
  const parts = file.split('/').filter((part) => part !== '' && part !== '.')
  const directory = parts.slice(0, -1)
  if (directory.length === 0) return '(root)'
  return directory.slice(0, 2).join('/')
}
