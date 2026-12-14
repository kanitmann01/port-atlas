import { createHash } from 'node:crypto'
import type { Edge, Node } from '../shared/contracts.ts'
import { isNodeId } from '../shared/ids.ts'
import type { Json, JsonObject } from '../shared/json.ts'

/** The extractor identity the Tier 3 pass records on every DataPoint node it adds. */
export const TIER3_EXTRACTOR = 'tier3-maps'

export interface Tier3Input {
  nodes: readonly Node[]
  edges: readonly Edge[]
  sourceRepo: string
  targetRepo: string
  /**
   * Exported source text by `<repo>:<file>` key, for the files the substrate
   * named. The substrate graph carries no intra-function facts (only a label,
   * a file and a line per symbol), so this pass reads the pinned export text
   * the build already holds. A function whose file is absent is skipped and
   * counted, never guessed at.
   */
  sources: ReadonlyMap<string, string>
}

export interface Tier3Result {
  nodes: Node[]
  edges: Edge[]
  summary: Record<string, number>
}

type Origin = 'parameter' | 'assignment' | 'unknown'

interface Accumulator {
  name: string
  isParameter: boolean
  isAssigned: boolean
  transformations: string[]
  destinations: string[]
  evidence: string[]
  firstLine: number
}

const PYTHON_KEYWORDS = new Set([
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
  'True',
  'False',
  'None',
])

const TYPESCRIPT_KEYWORDS = new Set([
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'default',
  'delete',
  'do',
  'else',
  'export',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'in',
  'instanceof',
  'let',
  'new',
  'null',
  'of',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'undefined',
  'var',
  'void',
  'while',
  'yield',
])

const GO_KEYWORDS = new Set([
  'append',
  'break',
  'cap',
  'case',
  'chan',
  'clear',
  'close',
  'complex',
  'const',
  'continue',
  'copy',
  'default',
  'defer',
  'delete',
  'else',
  'fallthrough',
  'false',
  'for',
  'func',
  'go',
  'goto',
  'if',
  'imag',
  'import',
  'interface',
  'iota',
  'len',
  'make',
  'map',
  'max',
  'min',
  'new',
  'nil',
  'package',
  'panic',
  'print',
  'println',
  'range',
  'real',
  'recover',
  'return',
  'select',
  'struct',
  'switch',
  'true',
  'type',
  'var',
])

/**
 * Predeclared Go type names that are type syntax, never data points
 * (issue #186). Conservative: a variable deliberately named like a
 * predeclared type is also skipped rather than emitted as a false point.
 */
const GO_PREDECLARED_TYPES = new Set([
  'any',
  'bool',
  'byte',
  'comparable',
  'complex64',
  'complex128',
  'error',
  'float32',
  'float64',
  'int',
  'int8',
  'int16',
  'int32',
  'int64',
  'rune',
  'string',
  'uint',
  'uint8',
  'uint16',
  'uint32',
  'uint64',
  'uintptr',
])

const PYTHON_EXTENSION = /\.py$/i
const SCRIPT_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i
const GO_EXTENSION = /\.go$/i

/**
 * A plausible data point name: one identifier, or a dotted member chain of
 * identifiers. Anything else captured from source text (a fragment spanning
 * statements or operators, as minified code produces) is not a data point.
 */
const DATA_POINT_NAME_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/

function isPlausibleDataPointName(name: string): boolean {
  return DATA_POINT_NAME_PATTERN.test(name)
}

/** Mutable count of captured names the scanner skipped as implausible. */
interface SkippedCounter {
  count: number
}

/** What one function scan found, plus how many captured names it skipped. */
interface FunctionScan {
  accs: Map<string, Accumulator>
  skippedDataPoints: number
}

/** Longest sanitized name segment kept whole in a data point id. */
const MAX_NAME_SEGMENT_LENGTH = 128

/**
 * The id-safe segment for one data point name: runs of characters outside
 * `[A-Za-z0-9_-]` become `_`, repeats collapse, and a trailing run is
 * stripped. When sanitizing or truncating changed the name, a short hash of
 * the original name and its function key is appended so two different names
 * that sanitize alike cannot collide on one id.
 */
function safeNameSegment(name: string, functionKey: string): string {
  const sanitized = name
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/_+$/, '')
  const truncated = sanitized.length > MAX_NAME_SEGMENT_LENGTH
  const segment = truncated
    ? sanitized.slice(0, MAX_NAME_SEGMENT_LENGTH).replace(/_+$/, '')
    : sanitized
  const base = segment === '' ? 'unnamed' : segment
  if (!truncated && base === name) return base
  const suffix = createHash('sha256').update(`${functionKey}\0${name}`).digest('hex').slice(0, 8)
  return `${base}_${suffix}`
}

function dataPointId(repo: string, functionKey: string, name: string): string {
  return `${repo}:DataPoint/${functionKey}__${safeNameSegment(name, functionKey)}`
}

function isFunctionNode(node: Node): boolean {
  return (node.kind === 'Symbol' || node.kind === 'Module') && node.label.endsWith('()')
}

function functionNameOf(node: Node): string {
  const bare = node.label.replace(/\(\)$/, '')
  const segments = bare.split(/[.::]/).filter((segment) => segment !== '')
  return segments[segments.length - 1] ?? bare
}

function localKeyOf(node: Node): string {
  const local = node.id.slice(node.id.indexOf(':') + 1)
  const slash = local.indexOf('/')
  const key = slash === -1 ? local : local.slice(slash + 1)
  return key.replace(/\s+/g, '_')
}

/** Cross-language name key: snake_case and camelCase spellings compare equal. */
function matchKey(value: string): string {
  return value.toLowerCase().replace(/[_$]/g, '')
}

function citation(repo: string, file: string, line: number): string {
  return `${repo}:${file}:${line}`
}

function stripPythonLine(line: string): string {
  return line
    .replace(/'''[\s\S]*?'''|"""[\s\S]*?"""/g, '""')
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '""')
    .replace(/#.*$/, '')
}

function stripScriptLine(line: string): string {
  return line
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, '""')
    .replace(/\/\/.*$/, '')
}

/**
 * Strip Go comments and string/rune literals across lines (issue #186):
 * a block comment or backtick raw string may span lines, so a per-line
 * stripper leaked their inner tokens as reads. The returned array has one
 * entry per input line (line numbers stay stable for citations); contents
 * inside a spanning comment or raw string become blank spaces.
 */
function stripGoLines(lines: readonly string[]): string[] {
  const stripped: string[] = []
  let inBlockComment = false
  let inRawString = false
  for (const line of lines) {
    let result = ''
    let index = 0
    while (index < line.length) {
      if (inBlockComment) {
        const end = line.indexOf('*/', index)
        if (end === -1) {
          result += ' '
          index = line.length
        } else {
          result += ' '
          index = end + 2
          inBlockComment = false
        }
        continue
      }
      if (inRawString) {
        const end = line.indexOf('`', index)
        if (end === -1) {
          result += ' '
          index = line.length
        } else {
          result += ' '
          index = end + 1
          inRawString = false
        }
        continue
      }
      const char = line[index] ?? ''
      if (char === '/' && line[index + 1] === '/') {
        result += ' '
        index = line.length
        continue
      }
      if (char === '/' && line[index + 1] === '*') {
        result += ' '
        index += 2
        inBlockComment = true
        continue
      }
      if (char === '`') {
        result += '""'
        index += 1
        inRawString = true
        continue
      }
      if (char === '"') {
        result += '""'
        index += 1
        while (index < line.length) {
          const next = line[index]
          if (next === '\\') {
            index += 2
            continue
          }
          index += 1
          if (next === '"') break
        }
        continue
      }
      if (char === "'") {
        result += "''"
        index += 1
        while (index < line.length) {
          const next = line[index]
          if (next === '\\') {
            index += 2
            continue
          }
          index += 1
          if (next === "'") break
        }
        continue
      }
      result += char
      index += 1
    }
    stripped.push(result)
  }
  return stripped
}

interface Read {
  name: string
  inCall: boolean
}

/**
 * Identifiers read in one stripped line. A bare callee name is not a data
 * point (it names a function, which Tier 2 already models), a keyword is not
 * one either, and an object key before a colon is not one. A dotted read is
 * one data point under its full dotted name.
 */
function readsOf(
  line: string,
  keywords: ReadonlySet<string>,
  ignored?: ReadonlySet<string>,
): Read[] {
  const reads: Read[] = []
  const stack: boolean[] = []
  const tokenPattern = /[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*/g
  let cursor = 0
  for (const match of line.matchAll(tokenPattern)) {
    const index = match.index ?? 0
    for (; cursor < index; cursor += 1) {
      const char = line[cursor] ?? ''
      if (char === '(') {
        let back = cursor - 1
        while (back >= 0 && (line[back] === ' ' || line[back] === '\t')) back -= 1
        const before = line[back] ?? ''
        stack.push(/[A-Za-z0-9_$.)\]]/.test(before))
      } else if (char === ')') {
        stack.pop()
      }
    }
    const name = match[0]
    const end = index + name.length
    let next = end
    while (next < line.length && (line[next] === ' ' || line[next] === '\t')) next += 1
    const after = line[next] ?? ''
    let prev = index - 1
    while (prev >= 0 && (line[prev] === ' ' || line[prev] === '\t')) prev -= 1
    const beforeChar = line[prev] ?? ''
    const dotted = name.includes('.')
    const isCallee = !dotted && after === '('
    const isObjectKey = after === ':' && (beforeChar === '{' || beforeChar === ',')
    if (!keywords.has(name) && !ignored?.has(name) && !isCallee && !isObjectKey) {
      reads.push({ name, inCall: stack.some(Boolean) })
    }
    cursor = end
  }
  return reads
}

function newAccumulator(name: string, firstLine: number): Accumulator {
  return {
    name,
    isParameter: false,
    isAssigned: false,
    transformations: [],
    destinations: [],
    evidence: [],
    firstLine,
  }
}

function addDestination(acc: Accumulator, destination: string): void {
  if (!acc.destinations.includes(destination)) acc.destinations.push(destination)
}

function addEvidence(acc: Accumulator, evidence: string): void {
  if (!acc.evidence.includes(evidence)) acc.evidence.push(evidence)
}

function addTransformation(acc: Accumulator, transformation: string): void {
  const trimmed = transformation.trim()
  if (trimmed !== '' && !acc.transformations.includes(trimmed)) {
    acc.transformations.push(trimmed)
  }
}

function recordRead(
  accs: Map<string, Accumulator>,
  read: Read,
  destination: string,
  repo: string,
  file: string,
  line: number,
): void {
  const acc = accs.get(read.name) ?? newAccumulator(read.name, line)
  accs.set(read.name, acc)
  addDestination(acc, read.inCall && destination !== 'return' ? 'call-argument' : destination)
  if (read.inCall && destination === 'assignment') {
    // A call argument that is also assigned keeps both destinations; the
    // assignment destination was added above only when not already present
    // as call-argument, so ensure it is recorded too.
    addDestination(acc, 'assignment')
  }
  addEvidence(acc, citation(repo, file, line))
}

function recordReads(
  accs: Map<string, Accumulator>,
  text: string,
  destination: string,
  keywords: ReadonlySet<string>,
  repo: string,
  file: string,
  line: number,
  ignored?: ReadonlySet<string>,
): void {
  for (const read of readsOf(text, keywords, ignored)) {
    recordRead(accs, read, destination, repo, file, line)
  }
}

function assignedAcc(
  accs: Map<string, Accumulator>,
  name: string,
  repo: string,
  file: string,
  line: number,
): Accumulator {
  const acc = accs.get(name) ?? newAccumulator(name, line)
  accs.set(name, acc)
  acc.isAssigned = true
  addEvidence(acc, citation(repo, file, line))
  return acc
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? ''
    if (char === '(' || char === '[' || char === '{' || char === '<') depth += 1
    else if (char === ')' || char === ']' || char === '}' || char === '>') {
      depth = Math.max(0, depth - 1)
    } else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index))
      start = index + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

function destructureNames(text: string): string[] {
  const names: string[] = []
  const trimmed = text.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    for (const part of splitTopLevel(trimmed.slice(1, -1))) {
      const entry = part.split(':').pop() ?? ''
      const name =
        entry
          .replace(/^\.\.\./, '')
          .split(/[=:(]/)[0]
          ?.trim() ?? ''
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) names.push(name)
    }
    return names
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    for (const part of splitTopLevel(trimmed.slice(1, -1))) {
      const name =
        part
          .replace(/^\.\.\./, '')
          .split(/[=:(]/)[0]
          ?.trim() ?? ''
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) names.push(name)
    }
    return names
  }
  return []
}

function pythonParameters(
  signature: string,
  accs: Map<string, Accumulator>,
  line: number,
  repo: string,
  file: string,
): void {
  for (const part of splitTopLevel(signature)) {
    const trimmed = part.trim()
    if (trimmed === '' || trimmed === '/' || trimmed === '*') continue
    const name =
      trimmed
        .replace(/^\*+/, '')
        .split(/[:=(\s]/)[0]
        ?.trim() ?? ''
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue
    if (name === 'self' || name === 'cls') continue
    const acc = accs.get(name) ?? newAccumulator(name, line)
    accs.set(name, acc)
    acc.isParameter = true
    addEvidence(acc, citation(repo, file, line))
  }
}

function scriptParameters(
  signature: string,
  accs: Map<string, Accumulator>,
  line: number,
  repo: string,
  file: string,
): void {
  for (const raw of splitTopLevel(signature)) {
    let part = raw.trim()
    part = part.replace(/^(?:public|private|protected|readonly|override|abstract)\s+/g, '')
    if (part === '') continue
    const destructured = destructureNames(part.split(/[:=]/)[0]?.trim() ?? '')
    const names =
      destructured.length > 0
        ? destructured
        : [
            part
              .replace(/^\.\.\./, '')
              .split(/[:=?(\s]/)[0]
              ?.trim() ?? '',
          ]
    for (const name of names) {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) || name === 'this') continue
      const acc = accs.get(name) ?? newAccumulator(name, line)
      accs.set(name, acc)
      acc.isParameter = true
      addEvidence(acc, citation(repo, file, line))
    }
  }
}

// Group 1 captures the whole comma-separated target list (ticket #181):
// it previously captured only the first target, so a sibling after a
// skipped blank (`_, trimmed := ...`) was lost with it. Group 2 is the
// compound operator and group 3 the right-hand side, as before.
const ASSIGNMENT_PATTERN =
  /^\s*(?:(?:const|let|var)\s+)?((?:this\.[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*|\{[^}]*\}|\[[^\]]*\])(?:\s*,\s*(?:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*|\{[^}]*\}|\[[^\]]*\]))*)\s*(\*\*|<<|>>|\+|-|\*|\/|%|&|\||\^)?=(?!=)\s*(.*)$/

function assignmentTargets(text: string): string[] {
  if (text.startsWith('{') || text.startsWith('[')) return destructureNames(text)
  return [text]
}

function processAssignmentLine(
  original: string,
  stripped: string,
  keywords: ReadonlySet<string>,
  repo: string,
  file: string,
  line: number,
  accs: Map<string, Accumulator>,
  skipped: SkippedCounter,
  skipBlankIdentifier = false,
  ignored?: ReadonlySet<string>,
): boolean {
  const match = ASSIGNMENT_PATTERN.exec(stripped)
  if (match?.[1] === undefined) return false
  const op = match[2] ?? ''
  const rhsStripped = match[3] ?? ''
  const rhsOriginal = (ASSIGNMENT_PATTERN.exec(original)?.[3] ?? rhsStripped)
    .trim()
    .replace(/\s*;$/, '')
  const transformationText = rhsOriginal.replace(/\s+#.*$/, '')
  const transformation = op === '' ? transformationText : `${op}= ${transformationText}`
  const targets: string[] = []
  for (const part of splitTopLevel(match[1])) {
    targets.push(...assignmentTargets(part.trim()))
  }
  for (const target of targets) {
    // Go only (ticket #181): the blank identifier discards the value and
    // names no data point, so it is skipped without counting, exactly as
    // the range and classic-for target handling above it already does.
    // Other targets on the same line and the right-hand reads still count.
    if (skipBlankIdentifier && target === '_') continue
    if (!isPlausibleDataPointName(target)) {
      skipped.count += 1
      continue
    }
    const acc = assignedAcc(accs, target, repo, file, line)
    addTransformation(acc, transformation)
    if (target.includes('.')) addDestination(acc, 'field-write')
    if (op !== '') addDestination(acc, 'assignment')
  }
  recordReads(accs, rhsStripped, 'assignment', keywords, repo, file, line, ignored)
  return true
}

function processBodyLine(
  original: string,
  stripped: string,
  keywords: ReadonlySet<string>,
  repo: string,
  file: string,
  line: number,
  accs: Map<string, Accumulator>,
  skipped: SkippedCounter,
  skipBlankIdentifier = false,
  ignored?: ReadonlySet<string>,
): void {
  const trimmed = stripped.trim()
  if (trimmed === '') return

  const returnMatch = /^(?:return|yield)\b\s*(.*)$/.exec(trimmed)
  if (returnMatch?.[1] !== undefined) {
    recordReads(accs, returnMatch[1], 'return', keywords, repo, file, line, ignored)
    return
  }

  const forMatch = /^(?:for|foreach)\s+(.+?)\s+(?:in|of)\s+(.+)$/.exec(trimmed)
  if (forMatch?.[1] !== undefined && forMatch[2] !== undefined) {
    const targetText = forMatch[1].replace(/^\(\s*(?:const|let|var)\s+/, '').replace(/\)$/, '')
    for (const part of splitTopLevel(targetText)) {
      for (const target of assignmentTargets(part.trim())) {
        // A loop target is free text until checked: on a minified line the
        // `in` or `of` the pattern found can belong to a later statement, so
        // the captured target spans code that is not a data point at all.
        if (!isPlausibleDataPointName(target)) {
          skipped.count += 1
          continue
        }
        assignedAcc(accs, target, repo, file, line)
      }
    }
    const expr = forMatch[2].replace(/\)\s*\{?\s*;?$/, '').replace(/:$/, '')
    recordReads(accs, expr, 'read', keywords, repo, file, line, ignored)
    return
  }

  // An assignment is judged on the stripped line; without one, every read is
  // a plain read, kept as a call argument when it sits inside a call.
  if (
    processAssignmentLine(
      original,
      stripped,
      keywords,
      repo,
      file,
      line,
      accs,
      skipped,
      skipBlankIdentifier,
      ignored,
    )
  )
    return
  recordReads(accs, stripped, 'read', keywords, repo, file, line, ignored)
}

function pythonFunction(
  text: string,
  name: string,
  startLine: number,
  repo: string,
  file: string,
): FunctionScan | null {
  const lines = text.split(/\r?\n/)
  const defPattern = new RegExp(`^([ \\t]*)(?:async\\s+)?def\\s+${name}\\s*\\(`)
  let defIndex = -1
  const hinted = startLine - 1
  if (lines[hinted] !== undefined && defPattern.test(lines[hinted])) {
    defIndex = hinted
  } else {
    defIndex = lines.findIndex((line) => defPattern.test(line))
  }
  if (defIndex === -1) return null
  const defLine = lines[defIndex] ?? ''
  const indent = (defLine.match(/^[ \t]*/)?.[0] ?? '').replace(/\t/g, '    ').length
  const accs = new Map<string, Accumulator>()

  // The signature may span lines; join until its parentheses balance.
  let signatureText = defLine
  let signatureEnd = defIndex
  const balance = (value: string): number => {
    let depth = 0
    for (const char of value) {
      if (char === '(') depth += 1
      else if (char === ')') depth -= 1
    }
    return depth
  }
  while (balance(stripPythonLine(signatureText)) > 0 && signatureEnd + 1 < lines.length) {
    signatureEnd += 1
    signatureText += `\n${lines[signatureEnd] ?? ''}`
  }
  const open = signatureText.indexOf('(')
  const close = signatureText.lastIndexOf(')')
  if (open !== -1 && close > open) {
    pythonParameters(signatureText.slice(open + 1, close), accs, defIndex + 1, repo, file)
  }

  const skipped: SkippedCounter = { count: 0 }
  for (let index = defIndex + 1; index < lines.length; index += 1) {
    const raw = lines[index] ?? ''
    if (raw.trim() === '') continue
    const lineIndent = (raw.match(/^[ \t]*/)?.[0] ?? '').replace(/\t/g, '    ').length
    if (lineIndent <= indent) break
    processBodyLine(
      raw,
      stripPythonLine(raw),
      PYTHON_KEYWORDS,
      repo,
      file,
      index + 1,
      accs,
      skipped,
    )
  }
  return { accs, skippedDataPoints: skipped.count }
}

function matchingClose(text: string, openIndex: number): number {
  let depth = 0
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index] ?? ''
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function scriptFunction(
  text: string,
  name: string,
  startLine: number,
  repo: string,
  file: string,
): FunctionScan | null {
  const lines = text.split(/\r?\n/)
  const strippedLines = lines.map(stripScriptLine)
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const signaturePattern = new RegExp(
    `(?:function\\s+${escaped}\\s*\\(|${escaped}\\s*=\\s*(?:async\\s*)?(?:function\\s*)?\\(|${escaped}\\s*\\()`,
  )
  let sigIndex = startLine - 1
  if (
    strippedLines[sigIndex] === undefined ||
    !signaturePattern.test(strippedLines[sigIndex] ?? '')
  ) {
    sigIndex = strippedLines.findIndex((line) => signaturePattern.test(line))
  }
  if (sigIndex === -1) return null

  const accs = new Map<string, Accumulator>()
  const skipped: SkippedCounter = { count: 0 }
  const joined = strippedLines.slice(sigIndex).join('\n')
  const openIndex = joined.indexOf('(')
  const closeIndex = openIndex === -1 ? -1 : matchingClose(joined, openIndex)
  if (openIndex === -1 || closeIndex === -1) return null
  scriptParameters(joined.slice(openIndex + 1, closeIndex), accs, sigIndex + 1, repo, file)

  const afterParams = joined.slice(closeIndex + 1)
  const arrowIndex = afterParams.indexOf('=>')
  const braceIndex = afterParams.indexOf('{')
  const arrowBody = arrowIndex === -1 ? '' : afterParams.slice(arrowIndex + 2).trimStart()
  const isBlockArrow = arrowIndex !== -1 && arrowBody.startsWith('{')
  if (braceIndex === -1 || (arrowIndex !== -1 && arrowIndex < braceIndex && !isBlockArrow)) {
    // Expression-bodied arrow: the expression after `=>` is the return value.
    if (arrowIndex !== -1 && !isBlockArrow) {
      const exprLineOffset = afterParams.slice(0, arrowIndex).split('\n').length - 1
      const exprText = afterParams.slice(arrowIndex + 2).split('\n')[0] ?? ''
      const lineNumber = sigIndex + exprLineOffset + 1
      recordReads(accs, exprText, 'return', TYPESCRIPT_KEYWORDS, repo, file, lineNumber)
    }
    return { accs, skippedDataPoints: skipped.count }
  }

  // Walk lines from the signature, counting braces on stripped lines, until
  // the opening brace seen after the parameters closes. The opener line
  // remainder after `{` is body text on that line.
  let depth = 0
  let opened = false
  for (let index = sigIndex; index < lines.length; index += 1) {
    const stripped = strippedLines[index] ?? ''
    const original = lines[index] ?? ''
    let bodyStripped = stripped
    let bodyOriginal = original
    if (!opened) {
      const braceAt = stripped.indexOf('{')
      if (braceAt === -1) {
        if (index > sigIndex + 40) break
        continue
      }
      opened = true
      depth = 1
      bodyStripped = stripped.slice(braceAt + 1)
      bodyOriginal = original.slice(original.indexOf('{') + 1)
      // Braces after the opener on the same line adjust the depth.
      processBodyLine(
        bodyOriginal,
        bodyStripped.replace(/[{}]/g, ' '),
        TYPESCRIPT_KEYWORDS,
        repo,
        file,
        index + 1,
        accs,
        skipped,
      )
      depth += countBraces(bodyStripped)
      if (depth <= 0) break
      continue
    }
    depth += countBraces(stripped)
    if (index === sigIndex) continue
    processBodyLine(
      original,
      stripped.replace(/[{}]/g, ' '),
      TYPESCRIPT_KEYWORDS,
      repo,
      file,
      index + 1,
      accs,
      skipped,
    )
    if (depth <= 0) break
  }
  return { accs, skippedDataPoints: skipped.count }
}

/** Names from one Go parameter or result list (shared types included), blank skipped. */
function goParameterNames(signature: string): string[] {
  const names: string[] = []
  const pending: string[] = []
  const add = (name: string): void => {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && name !== '_') names.push(name)
  }
  for (const raw of splitTopLevel(signature)) {
    const part = raw.trim()
    if (part === '') continue
    const tokens = part.split(/\s+/)
    const first = tokens[0] ?? ''
    if (tokens.length === 1) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(first)) pending.push(first)
      continue
    }
    for (const name of pending) add(name)
    pending.length = 0
    add(first)
  }
  return names
}

function goParameters(
  signature: string,
  accs: Map<string, Accumulator>,
  line: number,
  repo: string,
  file: string,
): void {
  for (const name of goParameterNames(signature)) {
    const acc = accs.get(name) ?? newAccumulator(name, line)
    accs.set(name, acc)
    acc.isParameter = true
    addEvidence(acc, citation(repo, file, line))
  }
}

function goLinePreprocess(line: string): string {
  return line.replace(':=', '=')
}

interface GoVarDeclaration {
  targets: string[]
  rhsStripped: string | undefined
  rhsOriginal: string | undefined
}

/**
 * Parse one local Go `var` declaration line (issue #186): `var _, y int`,
 * `var a, b int = 1, 2`, `var x string = clean(raw)`, `var n int`. The
 * declared type tokens are syntax, never reads or data points, while the
 * named targets become assignments and the right-hand side's reads still
 * count. Conservative: a multi-line `var (...)` block is not parsed here.
 */
function parseGoVarDeclaration(original: string, stripped: string): GoVarDeclaration | null {
  const trimmed = stripped.trim()
  const strippedMatch =
    /^var\s+([A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*)\s*([\s\S]*)$/.exec(trimmed)
  if (strippedMatch?.[1] === undefined) return null
  const targets = splitTopLevel(strippedMatch[1])
    .map((part) => part.trim())
    .filter((part) => part !== '')
  const restStripped = strippedMatch[2] ?? ''
  const eqStripped = restStripped.indexOf('=')
  const rhsStripped = eqStripped === -1 ? undefined : restStripped.slice(eqStripped + 1).trim()
  let rhsOriginal: string | undefined
  const originalMatch =
    /^var\s+([A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*)\s*([\s\S]*)$/.exec(
      original.trim(),
    )
  if (originalMatch?.[2] !== undefined) {
    const restOriginal = originalMatch[2]
    const eqOriginal = restOriginal.indexOf('=')
    if (eqOriginal !== -1) {
      rhsOriginal = restOriginal
        .slice(eqOriginal + 1)
        .trim()
        .replace(/\s*;$/, '')
    }
  }
  return { targets, rhsStripped, rhsOriginal }
}

function goBodyLine(
  original: string,
  stripped: string,
  repo: string,
  file: string,
  line: number,
  accs: Map<string, Accumulator>,
  skipped: SkippedCounter,
  ignored: ReadonlySet<string>,
): void {
  const trimmed = stripped.trim()
  if (trimmed === '') return
  const varDecl = parseGoVarDeclaration(original, stripped)
  if (varDecl !== null) {
    for (const target of varDecl.targets) {
      if (target === '_') continue
      if (!isPlausibleDataPointName(target)) {
        skipped.count += 1
        continue
      }
      const acc = assignedAcc(accs, target, repo, file, line)
      if (varDecl.rhsOriginal !== undefined) addTransformation(acc, varDecl.rhsOriginal)
      if (target.includes('.')) addDestination(acc, 'field-write')
    }
    if (varDecl.rhsStripped !== undefined) {
      recordReads(accs, varDecl.rhsStripped, 'assignment', GO_KEYWORDS, repo, file, line, ignored)
    }
    return
  }
  const rangeMatch = /^for\s+(.+?)\s*:=\s*range\s+(.+)$/.exec(trimmed)
  if (rangeMatch?.[1] !== undefined && rangeMatch[2] !== undefined) {
    for (const part of splitTopLevel(rangeMatch[1])) {
      const target = part.trim()
      if (target === '_' || !isPlausibleDataPointName(target)) {
        if (target !== '_') skipped.count += 1
        continue
      }
      assignedAcc(accs, target, repo, file, line)
    }
    const expr = rangeMatch[2].replace(/\s*\{\s*$/, '')
    recordReads(accs, expr, 'read', GO_KEYWORDS, repo, file, line, ignored)
    return
  }
  if (/^for\b/.test(trimmed) && trimmed.includes(';') && trimmed.includes(':=')) {
    const head = trimmed.slice(0, trimmed.indexOf(':='))
    const targets = head.replace(/^for\s+/, '')
    for (const part of splitTopLevel(targets)) {
      const target = part.trim()
      if (target === '_' || !isPlausibleDataPointName(target)) continue
      assignedAcc(accs, target, repo, file, line)
    }
    recordReads(accs, trimmed, 'read', GO_KEYWORDS, repo, file, line, ignored)
    return
  }
  processBodyLine(
    goLinePreprocess(original),
    goLinePreprocess(stripped),
    GO_KEYWORDS,
    repo,
    file,
    line,
    accs,
    skipped,
    true,
    ignored,
  )
}

function skipGoSpaces(text: string, from: number): number {
  let index = from
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index += 1
  return index
}

function matchingGoDelimiter(text: string, openIndex: number, open: string, close: string): number {
  let depth = 0
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index] ?? ''
    if (char === open) depth += 1
    else if (char === close) {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/** Consume one Go result part: a parenthesised result list or one result type. */
function consumeGoResultType(text: string, from: number): number {
  const index = skipGoSpaces(text, from)
  if (index >= text.length) return index
  const char = text[index] ?? ''
  if (
    char === '{' ||
    char === '=' ||
    char === ';' ||
    char === ',' ||
    char === ')' ||
    char === ']' ||
    char === '}'
  ) {
    return index
  }
  if (char === '(') {
    const close = matchingClose(text, index)
    return close === -1 ? -1 : close + 1
  }
  return consumeGoType(text, index)
}

/**
 * Consume one Go type expression from `from`, returning the index just
 * past it (or -1 when it cannot be read). Handles identifiers, pointers,
 * slices, arrays, maps, channels, structs, interfaces and nested func
 * types, so a function type is never mistaken for a closure literal just
 * because a composite or map literal brace follows it (issue #186).
 */
function consumeGoType(text: string, from: number): number {
  const index = skipGoSpaces(text, from)
  if (index >= text.length) return -1
  if (text.startsWith('...', index)) return consumeGoType(text, index + 3)
  const char = text[index] ?? ''
  if (char === '*') return consumeGoType(text, index + 1)
  if (text.startsWith('<-', index)) {
    let next = skipGoSpaces(text, index + 2)
    if (text.startsWith('chan', next) && !/[A-Za-z0-9_]/.test(text[next + 4] ?? '')) {
      next = skipGoSpaces(text, next + 4)
      if (text.startsWith('<-', next)) next = skipGoSpaces(text, next + 2)
    }
    return consumeGoType(text, next)
  }
  if (char === '[') {
    const close = matchingGoDelimiter(text, index, '[', ']')
    if (close === -1) return -1
    return consumeGoType(text, close + 1)
  }
  const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(index))?.[0]
  if (word === undefined) return -1
  if (word === 'map') {
    const next = skipGoSpaces(text, index + word.length)
    if (text[next] !== '[') return -1
    const close = matchingGoDelimiter(text, next, '[', ']')
    if (close === -1) return -1
    return consumeGoType(text, close + 1)
  }
  if (word === 'chan') {
    let next = skipGoSpaces(text, index + word.length)
    if (text.startsWith('<-', next)) next = skipGoSpaces(text, next + 2)
    return consumeGoType(text, next)
  }
  if (word === 'func') {
    const next = skipGoSpaces(text, index + word.length)
    if (text[next] !== '(') return -1
    const close = matchingClose(text, next)
    if (close === -1) return -1
    return consumeGoResultType(text, close + 1)
  }
  if (word === 'struct' || word === 'interface') {
    const next = skipGoSpaces(text, index + word.length)
    if (text[next] !== '{') return -1
    const close = matchingGoDelimiter(text, next, '{', '}')
    return close === -1 ? -1 : close + 1
  }
  let end = index + word.length
  while (true) {
    const dot = skipGoSpaces(text, end)
    if (text[dot] !== '.') break
    const member = /^\.\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(dot))
    if (member === null) break
    end = dot + member[0].length
  }
  const generic = skipGoSpaces(text, end)
  if (text[generic] === '[') {
    const close = matchingGoDelimiter(text, generic, '[', ']')
    if (close === -1) return -1
    end = close + 1
  }
  return end
}

/** A `func` right after `]` is an element type (`map[K]func`, `[]func`), not a literal. */
function isGoFunctionTypeContext(line: string, funcIndex: number): boolean {
  let previous = funcIndex - 1
  while (previous >= 0 && (line[previous] === ' ' || line[previous] === '\t')) previous -= 1
  return previous >= 0 && line[previous] === ']'
}

interface GoClosureSignature {
  paramsText: string
  resultNames: string[]
  bodyBrace: number
}

/**
 * Parse one actual Go closure literal at `funcIndex` on a stripped line
 * (issue #186): params, result type and body opening brace must all be
 * present. Named results (`(out int)`) are part of the closure scope like
 * parameters. Function types (whose result does not open a body),
 * including parenthesized conversions and map/slice element types, return
 * null and the scan continues to later `func` tokens on the same line.
 */
function parseGoFunctionLiteral(line: string, funcIndex: number): GoClosureSignature | null {
  if (isGoFunctionTypeContext(line, funcIndex)) return null
  const open = skipGoSpaces(line, funcIndex + 'func'.length)
  if (line[open] !== '(') return null
  const close = matchingClose(line, open)
  if (close === -1) return null
  const resultStart = skipGoSpaces(line, close + 1)
  const resultEnd = consumeGoResultType(line, close + 1)
  if (resultEnd === -1) return null
  const bodyBrace = skipGoSpaces(line, resultEnd)
  if (line[bodyBrace] !== '{') return null
  let resultNames: string[] = []
  if (resultStart < resultEnd && line[resultStart] === '(' && line[resultEnd - 1] === ')') {
    resultNames = goParameterNames(line.slice(resultStart + 1, resultEnd - 1))
  }
  return { paramsText: line.slice(open + 1, close), resultNames, bodyBrace }
}

interface GoClosureScope {
  params: ReadonlySet<string>
  depth: number
}

/** True when the token at `tokenStart` is a selector member after a dot. */
function isGoSelectorMember(line: string, tokenStart: number): boolean {
  let previous = tokenStart - 1
  while (previous >= 0 && (line[previous] === ' ' || line[previous] === '\t')) previous -= 1
  return previous >= 0 && line[previous] === '.'
}

/**
 * Scrub actual closure signatures and blank closure-parameter reads only
 * inside their own closure body (issue #186). Closure parameters and named
 * results are lexically scoped: an outer read of the same name after the
 * closure ends still counts, and a closure body's captured outer reads
 * (e.g. a param of the enclosing function) still count. Selector members
 * (`globalUser.x`) never match closure parameter names even when the
 * member name equals one, and whitespace around `.` is consumed when
 * blanking a parameter receiver chain (`x . Field`). Function types,
 * parenthesized conversions and multiple func tokens on one line are
 * handled by walking every `func` token; closure body assignments remain
 * folded into the enclosing scan as documented.
 */
function transformGoClosures(line: string, scopes: GoClosureScope[]): string {
  const output = line.split('')
  const blank = (start: number, end: number): void => {
    for (let index = start; index < end && index < output.length; index += 1) {
      output[index] = ' '
    }
  }
  let index = 0
  while (index < line.length) {
    const char = line[index] ?? ''
    if (/[A-Za-z_]/.test(char)) {
      let tokenEnd = index + 1
      while (tokenEnd < line.length && /[A-Za-z0-9_]/.test(line[tokenEnd] ?? '')) tokenEnd += 1
      const token = line.slice(index, tokenEnd)
      if (token === 'func') {
        const literal = parseGoFunctionLiteral(line, index)
        if (literal !== null) {
          blank(index, literal.bodyBrace + 1)
          scopes.push({
            params: new Set([...goParameterNames(literal.paramsText), ...literal.resultNames]),
            depth: 1,
          })
          index = literal.bodyBrace + 1
          continue
        }
        index = tokenEnd
        continue
      }
      if (!isGoSelectorMember(line, index) && scopes.some((scope) => scope.params.has(token))) {
        let chainEnd = tokenEnd
        while (true) {
          let dot = chainEnd
          while (dot < line.length && (line[dot] === ' ' || line[dot] === '\t')) dot += 1
          if (line[dot] !== '.') break
          let memberStart = dot + 1
          while (
            memberStart < line.length &&
            (line[memberStart] === ' ' || line[memberStart] === '\t')
          ) {
            memberStart += 1
          }
          const member = /^[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(memberStart))
          if (member === null) break
          chainEnd = memberStart + member[0].length
        }
        blank(index, chainEnd)
        index = chainEnd
        continue
      }
      index = tokenEnd
      continue
    }
    if (char === '{') {
      const top = scopes[scopes.length - 1]
      if (top !== undefined) top.depth += 1
      index += 1
      continue
    }
    if (char === '}') {
      const top = scopes[scopes.length - 1]
      if (top !== undefined) {
        top.depth -= 1
        if (top.depth <= 0) scopes.pop()
      }
      index += 1
      continue
    }
    index += 1
  }
  return output.join('')
}

interface GoBodyEntry {
  original: string
  stripped: string
  line: number
}

function countCharacter(text: string, target: string): number {
  let count = 0
  for (const char of text) if (char === target) count += 1
  return count
}

/**
 * Find local Go type declarations in a function body (issue #186) and mark
 * their lines to skip: `type Foo struct { ... }`, `type Alias = ...`, and
 * grouped `type ( ... )` blocks, including struct field lines. Their
 * declared names are collected so later type references (`var b Box`,
 * `make(Box, 0)`, `Box{}`) are not treated as data points. Conservative:
 * one type declaration per statement start line, no nested local type
 * declarations inside fields.
 */
function collectGoTypeSkips(entries: readonly GoBodyEntry[]): {
  skip: boolean[]
  localTypes: Set<string>
} {
  const skip = entries.map(() => false)
  const localTypes = new Set<string>()
  let mode: 'none' | 'group' | 'single' = 'none'
  let groupParens = 0
  let groupBraces = 0
  let singleBraces = 0
  const declaredName = (text: string): string | null => {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[[^\]]*\])?\s/.exec(`${text.trim()} `)
    return match?.[1] ?? null
  }
  const addGroupNames = (content: string): void => {
    let start = 0
    let depth = 0
    const addPart = (part: string): void => {
      const trimmedPart = part.trim()
      if (trimmedPart === '') return
      const name = declaredName(trimmedPart)
      if (name !== null) localTypes.add(name)
    }
    for (let cursor = 0; cursor < content.length; cursor += 1) {
      const char = content[cursor] ?? ''
      if (char === '(' || char === '[' || char === '{') depth += 1
      else if (char === ')' || char === ']' || char === '}') depth = Math.max(0, depth - 1)
      else if (char === ';' && depth === 0) {
        addPart(content.slice(start, cursor))
        start = cursor + 1
      }
    }
    addPart(content.slice(start))
  }
  for (let index = 0; index < entries.length; index += 1) {
    const stripped = entries[index]?.stripped ?? ''
    const trimmed = stripped.trim()
    if (mode === 'none') {
      const decl = /^type\s+(.*)$/.exec(trimmed)
      if (decl === null) continue
      skip[index] = true
      const rest = decl[1] ?? ''
      if (rest.startsWith('(')) {
        groupParens = countCharacter(stripped, '(') - countCharacter(stripped, ')')
        groupBraces = 0
        if (groupParens > 0) mode = 'group'
        else {
          const close = matchingClose(rest, 0)
          addGroupNames(close === -1 ? rest.slice(1) : rest.slice(1, close))
          groupParens = 0
          mode = 'none'
        }
        continue
      }
      const name = declaredName(rest)
      if (name !== null) localTypes.add(name)
      singleBraces = countCharacter(stripped, '{') - countCharacter(stripped, '}')
      if (singleBraces > 0) mode = 'single'
      else {
        singleBraces = 0
        mode = 'none'
      }
      continue
    }
    skip[index] = true
    if (mode === 'group') {
      if (
        groupBraces === 0 &&
        trimmed !== '' &&
        !trimmed.startsWith(')') &&
        !trimmed.startsWith('(')
      ) {
        const name = declaredName(trimmed)
        if (name !== null) localTypes.add(name)
      }
      groupBraces += countCharacter(stripped, '{') - countCharacter(stripped, '}')
      if (groupBraces < 0) groupBraces = 0
      groupParens += countCharacter(stripped, '(') - countCharacter(stripped, ')')
      if (groupParens <= 0) {
        mode = 'none'
        groupParens = 0
        groupBraces = 0
      }
    } else {
      singleBraces += countCharacter(stripped, '{') - countCharacter(stripped, '}')
      if (singleBraces <= 0) {
        mode = 'none'
        singleBraces = 0
      }
    }
  }
  return { skip, localTypes }
}

function goFunction(
  text: string,
  name: string,
  startLine: number,
  repo: string,
  file: string,
): FunctionScan | null {
  const lines = text.split(/\r?\n/)
  const strippedLines = stripGoLines(lines)
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const signaturePattern = new RegExp(
    `^\\s*func\\s+(?:\\([^)]*\\)\\s*)?${escaped}\\s*(?:\\[[^\\]]*\\]\\s*)?\\(`,
  )
  const matches = (index: number): boolean =>
    strippedLines[index] !== undefined && signaturePattern.test(strippedLines[index] ?? '')
  let sigIndex = startLine - 1
  if (!matches(sigIndex)) {
    let found = -1
    for (let index = Math.max(0, sigIndex); index < strippedLines.length; index += 1) {
      if (matches(index)) {
        found = index
        break
      }
    }
    if (found === -1) found = strippedLines.findIndex((_, index) => matches(index))
    sigIndex = found
  }
  if (sigIndex === -1) return null

  const accs = new Map<string, Accumulator>()
  const skipped: SkippedCounter = { count: 0 }
  const joined = strippedLines.slice(sigIndex).join('\n')
  const signatureMatch = signaturePattern.exec(joined)
  if (signatureMatch === null) return null
  const openIndex = (signatureMatch.index ?? 0) + signatureMatch[0].length - 1
  const closeIndex = matchingClose(joined, openIndex)
  if (closeIndex === -1) return null
  goParameters(joined.slice(openIndex + 1, closeIndex), accs, sigIndex + 1, repo, file)
  // Named results are parameters in Go (ticket #181): a parenthesised
  // result group after the parameter list, `(result T, err error)`, names
  // its identifiers exactly like a parameter list, so they are read with
  // the same helper and keep parameter origin. An unnamed group
  // (`(string, error)`) names nothing: its single-token parts stay pending
  // in goParameters and are never flushed, and a bare unnamed result type
  // has no paren group to read.
  const resultsText = joined.slice(closeIndex + 1)
  const resultsOpen = resultsText.indexOf('(')
  const resultsBrace = resultsText.indexOf('{')
  if (resultsOpen !== -1 && (resultsBrace === -1 || resultsOpen < resultsBrace)) {
    const resultsClose = matchingClose(joined, closeIndex + 1 + resultsOpen)
    if (resultsClose !== -1) {
      goParameters(
        joined.slice(closeIndex + 1 + resultsOpen + 1, resultsClose),
        accs,
        sigIndex + 1,
        repo,
        file,
      )
    }
  }

  let depth = 0
  let opened = false
  const entries: GoBodyEntry[] = []
  for (let index = sigIndex; index < lines.length; index += 1) {
    const stripped = strippedLines[index] ?? ''
    const original = lines[index] ?? ''
    if (!opened) {
      const braceAt = stripped.indexOf('{')
      if (braceAt === -1) {
        if (index > sigIndex + 40) break
        continue
      }
      opened = true
      depth = 1
      const bodyStripped = stripped.slice(braceAt + 1)
      const originalBrace = original.indexOf('{')
      const bodyOriginal = originalBrace === -1 ? original : original.slice(originalBrace + 1)
      entries.push({ original: bodyOriginal, stripped: bodyStripped, line: index + 1 })
      depth += countBraces(bodyStripped)
      if (depth <= 0) break
      continue
    }
    depth += countBraces(stripped)
    entries.push({ original, stripped, line: index + 1 })
    if (depth <= 0) break
  }
  // Local type declarations are skipped and their names ignored so type
  // tokens never become data points; predeclared type names are ignored
  // for the same reason (issue #186). Closure parameters are scoped by
  // transformGoClosures instead, so outer reads of the same name survive.
  // A local type declared inside a nested block may shadow an existing
  // parameter; keep that existing accumulator and its outer reads instead
  // of letting the function-wide type name delete or hide it.
  const { skip, localTypes } = collectGoTypeSkips(entries)
  const existingNames = new Set(accs.keys())
  const ignored = new Set<string>(GO_PREDECLARED_TYPES)
  const ignoredLocalTypes = new Set<string>()
  for (const name of localTypes) {
    if (existingNames.has(name)) continue
    ignoredLocalTypes.add(name)
    ignored.add(name)
  }
  const closureScopes: GoClosureScope[] = []
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex]
    if (entry === undefined) continue
    const closureScoped = transformGoClosures(entry.stripped, closureScopes)
    if (skip[entryIndex] === true) continue
    goBodyLine(
      entry.original,
      closureScoped.replace(/[{}]/g, ' '),
      repo,
      file,
      entry.line,
      accs,
      skipped,
      ignored,
    )
  }
  // Defence in depth behind the assignment skip (ticket #181): a read path
  // that scans a whole line (the classic-for init) can still capture the
  // blank identifier as a read. It names no data point in Go, so drop it.
  // Predeclared and local type names are dropped even if an assignment or
  // parameter target happened to use one.
  accs.delete('_')
  for (const name of ignoredLocalTypes) accs.delete(name)
  for (const name of GO_PREDECLARED_TYPES) accs.delete(name)
  return { accs, skippedDataPoints: skipped.count }
}

function countBraces(line: string): number {
  let delta = 0
  for (const char of line) {
    if (char === '{') delta += 1
    else if (char === '}') delta -= 1
  }
  return delta
}

interface DraftDataPoint {
  id: string
  repo: string
  functionId: string
  functionName: string
  file: string
  acc: Accumulator
}

function originOf(acc: Accumulator): Origin {
  if (acc.isParameter) return 'parameter'
  if (acc.isAssigned) return 'assignment'
  return 'unknown'
}

/**
 * Tier 3 data-point map over the combined graph.
 *
 * The substrate emits no intra-function facts, so inside each Tier 2 function
 * this pass reads the pinned export text deterministically: parameters are
 * the origin of a parameter data point, single-line assignments (including
 * augmented assignments, destructure targets, loop targets and field writes)
 * are its transformation, and reads record where the value goes (assignment,
 * call argument, return, field write, or a plain read). Python (`.py`),
 * the script family the proving pair uses (`.ts`, `.tsx`, `.js`, `.jsx`,
 * `.mjs`, `.cjs`, `.mts`, `.cts`) and Go (`.go`, ticket #177: named
 * parameters with the receiver skipped, `:=` and `=` assignments, range
 * and classic loop targets, returns and reads; ticket #181: named result
 * groups are parameters and the blank identifier `_` names no data point;
 * issue #186: typed `var` declarations record their named targets without
 * leaking types or `_`, multi-line block comments and backtick raw strings
 * are stripped across lines with line numbers kept stable, predeclared Go
 * types and local type names declared by skipped local type blocks
 * (including single-line grouped forms) are excluded from data points
 * unless shadowing an existing parameter or named result, local type
 * declaration blocks are skipped, actual one-line closure literals are
 * scrubbed while function types stay untouched, and closure parameters
 * and named results are scoped to their closure body so inner reads are
 * suppressed while outer reads and selector members of the same name
 * still count) are covered;
 * every other file is skipped
 * and counted. Strings and comments are stripped before reads are scanned,
 * multi-line expressions contribute their reads but only a single-line
 * right-hand side becomes transformation text, and a name read but never
 * assigned or declared a parameter keeps origin `unknown`. Documented Go
 * limits: closures and local type declarations are still not separated
 * from the enclosing body, so closure-body assignments fold into the
 * outer scan and multi-line closure signatures still leak their tokens;
 * a `var (...)` declaration block is not parsed as declarations; and an
 * `if` init statement records its target as a read (origin `unknown`)
 * rather than an assignment.
 * A plausible name read is
 * never dropped (an unknown-origin data point is still emitted), but a
 * captured fragment that is not an identifier or a dotted member chain, as
 * minified code produces, is skipped and counted as
 * `tier3SkippedDataPoints` instead of becoming a data point.
 *
 * A source data point matches a target one when the containing function
 * names and the data point names compare equal under case and underscore
 * folding (so `fetch_inbox` matches `fetchInbox` and `user_id` matches
 * `userId`), paired in id order. Matched pairs trace with `ports_to` and
 * carry each other's id as `counterpart`; unmatched points carry
 * `counterpart: unknown` and `matchStatus: unmatched`, in the Tier 0
 * convention, so a proof record can report Tier 3 missing instead of a
 * silent absence. Each data point is contained by its function with a
 * `tier: tier3` edge, and its props carry `tier`, `origin`,
 * `transformations`, `destinations` and `evidence` pointers
 * (`repo:file:line`) for the #67 tier conformance vocabulary.
 *
 * The pass is idempotent: running it on its own output adds nothing.
 */
export function applyTier3Maps(input: Tier3Input): Tier3Result {
  const edgeIds = new Set(input.edges.map((edge) => edge.id))
  const addedEdges: Edge[] = []
  const addEdge = (edge: Edge): void => {
    if (edgeIds.has(edge.id)) return
    edgeIds.add(edge.id)
    addedEdges.push(edge)
  }

  const drafts: DraftDataPoint[] = []
  let functions = 0
  let skippedFunctions = 0
  let skippedDataPoints = 0
  const functionNodes = input.nodes
    .filter(isFunctionNode)
    .sort((left, right) => (left.id < right.id ? -1 : 1))
  for (const fn of functionNodes) {
    if (fn.file === undefined) {
      skippedFunctions += 1
      continue
    }
    const text = input.sources.get(`${fn.repo}:${fn.file}`)
    if (text === undefined) {
      skippedFunctions += 1
      continue
    }
    const name = functionNameOf(fn)
    const line = fn.line ?? 1
    const scan = PYTHON_EXTENSION.test(fn.file)
      ? pythonFunction(text, name, line, fn.repo, fn.file)
      : SCRIPT_EXTENSION.test(fn.file)
        ? scriptFunction(text, name, line, fn.repo, fn.file)
        : GO_EXTENSION.test(fn.file)
          ? goFunction(text, name, line, fn.repo, fn.file)
          : null
    if (scan === null) {
      skippedFunctions += 1
      continue
    }
    functions += 1
    skippedDataPoints += scan.skippedDataPoints
    const key = localKeyOf(fn)
    for (const acc of scan.accs.values()) {
      // Defence in depth behind the scanner checks: a captured name that is
      // not a plausible data point, or an id that still fails the node id
      // grammar, is skipped and counted here rather than emitted.
      if (!isPlausibleDataPointName(acc.name)) {
        skippedDataPoints += 1
        continue
      }
      const id = dataPointId(fn.repo, key, acc.name)
      if (!isNodeId(id)) {
        skippedDataPoints += 1
        continue
      }
      drafts.push({
        id,
        repo: fn.repo,
        functionId: fn.id,
        functionName: name,
        file: fn.file,
        acc,
      })
    }
  }

  // Counterpart pairing by folded function and data point names, in id order.
  const counterpart = new Map<string, string>()
  const groupKey = (draft: DraftDataPoint): string =>
    `${matchKey(draft.functionName)}|${matchKey(draft.acc.name)}`
  const sourcesByKey = new Map<string, DraftDataPoint[]>()
  const targetsByKey = new Map<string, DraftDataPoint[]>()
  for (const draft of drafts) {
    const bucket = draft.repo === input.sourceRepo ? sourcesByKey : targetsByKey
    if (draft.repo !== input.sourceRepo && draft.repo !== input.targetRepo) continue
    bucket.set(groupKey(draft), [...(bucket.get(groupKey(draft)) ?? []), draft])
  }
  const portEdges: Edge[] = []
  for (const [key, sources] of sourcesByKey) {
    const targets = (targetsByKey.get(key) ?? []).sort((a, b) => (a.id < b.id ? -1 : 1))
    const orderedSources = [...sources].sort((a, b) => (a.id < b.id ? -1 : 1))
    orderedSources.forEach((source, index) => {
      const target = targets[index]
      if (target === undefined) return
      counterpart.set(source.id, target.id)
      counterpart.set(target.id, source.id)
      portEdges.push({
        id: `${source.id}|ports_to|${target.id}`,
        source: source.id,
        target: target.id,
        relation: 'ports_to',
        props: { tier: 'tier3' },
        provenance: 'parsed',
        // Exact folded-name match (ticket #148 review): confidence 1 records
        // the deterministic rule, not an estimate.
        confidence: 1,
        evidence: [source.acc.evidence[0] ?? source.id, target.acc.evidence[0] ?? target.id],
      })
    })
  }

  const generated: Node[] = []
  let matched = 0
  for (const draft of drafts) {
    const other = counterpart.get(draft.id)
    if (other !== undefined) matched += 1
    const props: JsonObject = {
      tier: 'tier3',
      name: draft.acc.name,
      functionName: draft.functionName,
      origin: originOf(draft.acc) as Json,
      transformations: [...draft.acc.transformations] as Json,
      destinations: [...draft.acc.destinations] as Json,
      evidence: [...draft.acc.evidence] as Json,
      counterpart: other ?? 'unknown',
      matchStatus: other === undefined ? 'unmatched' : 'matched',
    }
    const node: Node = {
      id: draft.id,
      repo: draft.repo,
      kind: 'DataPoint',
      label: draft.acc.name,
      file: draft.file,
      line: draft.acc.firstLine,
      props,
      provenance: 'parsed',
      extractor: TIER3_EXTRACTOR,
    }
    generated.push(node)
  }
  // Regenerated data points replace any same-id node from an earlier run, so
  // a second application yields the same nodes, never duplicates.
  const generatedIds = new Set(drafts.map((draft) => draft.id))
  const mergedNodes: Node[] = [
    ...input.nodes.filter((node) => !generatedIds.has(node.id)),
    ...generated,
  ]

  for (const draft of drafts) {
    addEdge({
      id: `${draft.functionId}|contains|${draft.id}`,
      source: draft.functionId,
      target: draft.id,
      relation: 'contains',
      props: { tier: 'tier3' },
      provenance: 'parsed',
      evidence: [...draft.acc.evidence],
    })
  }
  for (const edge of portEdges) addEdge(edge)

  return {
    nodes: mergedNodes,
    edges: [...input.edges, ...addedEdges],
    summary: {
      tier3Functions: functions,
      tier3DataPoints: drafts.length,
      tier3Matched: matched,
      tier3Unmatched: drafts.length - matched,
      tier3Edges: addedEdges.length,
      tier3SkippedFunctions: skippedFunctions,
      tier3SkippedDataPoints: skippedDataPoints,
    },
  }
}
