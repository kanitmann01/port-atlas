import { existsSync, statSync } from 'node:fs'
import { extname, resolve, sep } from 'node:path'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

export type ConsoleLookup =
  | { kind: 'file'; path: string; contentType: string }
  | { kind: 'outside' }
  | { kind: 'missing' }

const HTML = MIME['.html'] as string

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile()
}

/**
 * Resolve a request path inside the console folder only. A real file is
 * served with its MIME type; any other path is a client-side route and gets
 * the index page. A path that escapes the folder (dot segments, encoded or
 * not) is reported as outside and is never read.
 */
export function lookupConsoleFile(consoleDir: string, pathname: string): ConsoleLookup {
  if (consoleDir === '') return { kind: 'missing' }
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return { kind: 'outside' }
  }
  if (decoded.includes('\0')) return { kind: 'outside' }
  const base = resolve(consoleDir)
  const candidate = resolve(base, `.${decoded.startsWith('/') ? decoded : `/${decoded}`}`)
  if (candidate !== base && !candidate.startsWith(base + sep)) return { kind: 'outside' }
  if (isFile(candidate)) {
    return {
      kind: 'file',
      path: candidate,
      contentType: MIME[extname(candidate).toLowerCase()] ?? 'application/octet-stream',
    }
  }
  const index = resolve(base, 'index.html')
  if (isFile(index)) return { kind: 'file', path: index, contentType: HTML }
  return { kind: 'missing' }
}
