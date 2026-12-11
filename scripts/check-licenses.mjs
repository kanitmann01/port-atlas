import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const mode = process.argv[2] ?? '--check'
if (!['--check', '--write'].includes(mode) || process.argv.length > 3) {
  throw new Error('Usage: check-licenses.mjs [--check|--write]')
}
const allowed = new Set([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'BlueOak-1.0.0',
  '0BSD',
])
const orOnly = new Set(['WTFPL', 'CC0-1.0'])
const exceptions = JSON.parse(readFileSync('licensing-exceptions.json', 'utf8'))
const packageExceptions = exceptions.filter((entry) => !entry.kind)
// Packages that publish no licence file; the text is recorded in third-party-licences/ with
// its upstream source, and the owner confirms each one. See docs/licensing.md.
const reviewedTexts = new Map([
  ['react-compiler-runtime@1.0.0', 'third-party-licences/react-compiler-runtime-1.0.0-MIT.txt'],
  ['react-remove-scroll-bar@2.3.8', 'third-party-licences/react-remove-scroll-bar-2.3.8-MIT.txt'],
])
const usedExceptions = new Set()
const failures = []

function runPnpm(args, options) {
  const execPath = process.env.npm_execpath
  const shell = !execPath && process.platform === 'win32'
  return execFileSync(
    execPath ? process.execPath : shell ? 'corepack.cmd' : 'corepack',
    execPath ? [execPath, ...args] : ['pnpm', ...args],
    { ...options, shell },
  )
}

function inventory(production) {
  const args = ['licenses', 'list', ...(production ? ['--prod'] : []), '--json']
  const groups = JSON.parse(runPnpm(args, { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }))
  return Object.values(groups)
    .flat()
    .flatMap((item) =>
      item.paths.map((path) => {
        const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
        if (!item.name || !manifest.version || manifest.name !== item.name || !item.license)
          throw new Error(`Invalid licence metadata: ${path}`)
        return {
          name: item.name,
          version: manifest.version,
          license: item.license,
          path,
          homepage: item.homepage ?? '',
        }
      }),
    )
}
function key(item) {
  return `${item.name}@${item.version}`
}
function expression(text) {
  const tokens = text.match(/\(|\)|[A-Za-z0-9.+-]+/g) ?? []
  if (!tokens.length || tokens.join('') !== text.replace(/\s+/g, ''))
    throw new Error('malformed SPDX expression')
  let i = 0
  function primary() {
    const token = tokens[i++]
    if (token === '(') {
      const result = or()
      if (tokens[i++] !== ')') throw new Error('unclosed parenthesis')
      return result
    }
    if (!token || ['AND', 'OR', ')', 'WITH'].includes(token))
      throw new Error('expected SPDX identifier')
    return { id: token }
  }
  function and() {
    let node = primary()
    while (tokens[i] === 'AND') {
      i++
      node = { op: 'AND', left: node, right: primary() }
    }
    return node
  }
  function or() {
    let node = and()
    while (tokens[i] === 'OR') {
      i++
      node = { op: 'OR', left: node, right: and() }
    }
    return node
  }
  const result = or()
  if (i !== tokens.length) throw new Error('unsupported SPDX syntax')
  return result
}
function identifiers(node) {
  return node.id ? [node.id] : [...identifiers(node.left), ...identifiers(node.right)]
}
function select(node, withinOr = false) {
  if (node.id) return allowed.has(node.id) || (withinOr && orOnly.has(node.id)) ? [node.id] : null
  const left = select(node.left, withinOr || node.op === 'OR')
  const right = select(node.right, withinOr || node.op === 'OR')
  if (node.op === 'OR') return left ?? right
  return left && right ? [...left, ...right] : null
}
function exceptionFor(item) {
  return packageExceptions.find(
    (entry) =>
      (entry.name === item.name || entry.platformPackages?.includes(item.name)) &&
      entry.version === item.version &&
      entry.license === item.license,
  )
}
function licenseFiles(path) {
  return readdirSync(path)
    .filter((name) => /^(?:licen[cs]e|copying)(?:[._-].*)?$/i.test(name))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(path, name), 'utf8').trim() }))
}
function containsLicense(text, id) {
  const lower = text.toLowerCase()
  if (id === 'MIT') return lower.includes('permission is hereby granted, free of charge')
  if (id === 'ISC') return lower.includes('permission to use, copy, modify, and/or distribute')
  if (id === 'Apache-2.0') return lower.includes('apache license') && lower.includes('version 2.0')
  if (id === 'BSD-2-Clause' || id === 'BSD-3-Clause')
    return lower.includes('redistribution and use in source and binary forms')
  if (id === 'CC0-1.0') return lower.includes('cc0 1.0 universal')
  if (id === 'WTFPL') return lower.includes('do what the fuck you want to public license')
  return lower.includes(id.toLowerCase())
}

const all = inventory(false)
const prod = inventory(true)
const production = new Set(prod.map(key))
for (const entry of packageExceptions) {
  if (
    !entry.name ||
    !entry.version ||
    !entry.license ||
    entry.scope !== 'development-only' ||
    !entry.approvedBy ||
    !entry.rationale
  )
    throw new Error('Invalid licensing exception')
}
if (exceptions.length !== packageExceptions.length) throw new Error('Unknown exception kind')
const trackedPaths = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
  { encoding: 'utf8' },
)
  .split('\0')
  .filter(Boolean)
for (const path of trackedPaths.filter((path) => /\.(?:woff2?|ttf|otf)$/i.test(path)))
  failures.push(`${path}: Vendored font has no asset approval`)
for (const item of all) {
  try {
    const tree = expression(item.license)
    const ids = identifiers(tree)
    if (
      ids.some((id) =>
        /^(?:GPL|LGPL|AGPL|SSPL)(?:-|$)|commons.?clause|^(?:unknown|unlicensed|none|noassertion)$/i.test(
          id,
        ),
      )
    )
      throw new Error('always-fail licence')
    const exception = exceptionFor(item)
    const selected = select(tree)
    const unknown = ids.filter((id) => !allowed.has(id) && !orOnly.has(id))
    if (!selected || unknown.length) {
      if (exception) {
        if (production.has(key(item)))
          throw new Error('development-only exception is a production dependency')
        usedExceptions.add(exception)
      } else throw new Error(`unapproved licence: ${item.license}`)
    }
  } catch (error) {
    failures.push(`${key(item)} (${item.license}): ${error.message}`)
  }
}
for (const exception of packageExceptions) {
  if (!usedExceptions.has(exception))
    failures.push(`Stale exception: ${exception.name}@${exception.version} (${exception.license})`)
}
if (failures.length) {
  console.error(`Licence policy failures:\n${[...new Set(failures)].sort().join('\n')}`)
  process.exit(1)
}
const unique = new Map(prod.map((item) => [key(item), item]))
const sections = []
for (const item of [...unique.values()].sort((a, b) => key(a).localeCompare(key(b), 'en'))) {
  const tree = expression(item.license)
  const chosen = select(tree)
  const files = licenseFiles(item.path)
  const reviewed = reviewedTexts.get(key(item))
  if (!files.length && reviewed) {
    const text = existsSync(reviewed) ? readFileSync(reviewed, 'utf8').trim() : ''
    if (
      !text ||
      !chosen ||
      chosen.some((id) => !containsLicense(text, id)) ||
      (chosen.includes('Apache-2.0') && !text.includes('END OF TERMS AND CONDITIONS'))
    ) {
      failures.push(`${key(item)}: reviewed licence text is missing or invalid`)
      continue
    }
    files.push({ name: reviewed, text })
  }
  if (files.some((file) => !file.text)) {
    failures.push(`${key(item)}: licence file is empty`)
    continue
  }
  if (!files.length) {
    failures.push(`${key(item)}: licence text is missing`)
    continue
  }
  if (
    item.license.includes(' OR ') &&
    (!chosen || chosen.some((id) => !files.some((file) => containsLicense(file.text, id))))
  ) {
    failures.push(`${key(item)}: selected OR branch text is missing`)
    continue
  }
  const headings = [
    `## ${key(item)}`,
    '',
    `Declared licence: ${item.license}`,
    ...(chosen ? [`Selected terms: ${chosen.join(' AND ')}`] : []),
    ...(item.homepage ? [`Source: ${item.homepage}`] : []),
    '',
  ]
  for (const file of files)
    headings.push(
      `### ${file.name}`,
      '',
      '```text',
      file.text.replace(/```/g, '``\u200b`'),
      '```',
      '',
    )
  sections.push(headings.join('\n'))
}
if (failures.length) {
  console.error(`Notice failures:\n${failures.join('\n')}`)
  process.exit(1)
}
const notice = (
  '# Third-party notices\n\nGenerated by `pnpm check:licenses --write`. Production dependencies; see docs/licensing.md.\n\n' +
  sections.join('\n')
).replace(/\r\n/g, '\n')
const noticePath = 'THIRD-PARTY-NOTICES.md'
if (mode === '--write') {
  writeFileSync(noticePath, notice)
  console.log(`Wrote notices for ${unique.size} production packages`)
} else {
  let actual = ''
  try {
    actual = readFileSync(noticePath, 'utf8')
  } catch {}
  if (actual !== notice) {
    console.error('THIRD-PARTY-NOTICES.md is missing or stale; run pnpm check:licenses --write')
    process.exitCode = 1
  } else console.log(`Licence policy and notices match ${all.length} installed dependency entries`)
}
