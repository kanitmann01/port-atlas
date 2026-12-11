// One line only: an odd backtick count must not pair across lines.
export const BACKTICKED = /`([^`\n]+)`/g
// A path-like word in prose: `a/b.ts` or `settings.py`.
export const PROSE_TOKEN =
  /[A-Za-z0-9_@.+-]+(?:\/[A-Za-z0-9_@.+-]+)+|[A-Za-z0-9_@-]+\.[A-Za-z0-9]+/g
/** A token ending in a known source-file extension. */
export const SOURCE_FILE = /\.(?:py|pyi|ts|tsx|js|jsx|css|md|json|svg|html)$/i

/** A citation candidate: it has a path separator or a known code extension. */
export function isCitationToken(value: string): boolean {
  return value.includes('/') || SOURCE_FILE.test(value)
}
