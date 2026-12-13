import type { ReactNode } from 'react'

/**
 * Sanitised Markdown for a synced ticket body (ticket #15): blocks and
 * inline spans become React elements directly, never HTML strings, so raw
 * markup in a body can only ever render as text. Links and images keep
 * their target only over http, https or mailto; anything else (a
 * javascript: URL above all) renders as its plain text with no anchor.
 * HTML comments, which is how the port-atlas link marker travels, render
 * as nothing. No Markdown package is taken on for this: the subset a
 * ticket body needs (headings, lists, quotes, fences, emphasis, code,
 * links) is small, and hand-rendering keeps the licence gate untouched.
 */

const FENCE = /^\s*(`{3,}|~{3,})/
const HEADING = /^(#{1,6})\s+(.*)$/
const RULE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/
const UNORDERED = /^\s*[-*+]\s+(.*)$/
const ORDERED = /^\s*\d+[.)]\s+(.*)$/
const QUOTE = /^\s*>\s?(.*)$/
const TASK = /^\[( |x|X)\]\s+(.*)$/
const COMMENT = /^<!--[\s\S]*?-->/
const AUTOLINK = /^<((?:https?|mailto):[^\s>]+)>/i

function safeUrl(raw: string): string | null {
  const url = raw.trim()
  if (url === '' || /[\s\\]/.test(url)) return null
  if (/^(?:https?:\/\/|mailto:)[^\s]+$/i.test(url)) return url
  return null
}

function linkElement(url: string, label: ReactNode, key: string): ReactNode {
  return (
    <a key={key} href={url} target="_blank" rel="noreferrer" className="text-accent-text underline">
      {label}
    </a>
  )
}

/** The target of a `[label](url)` span starting at `open`, or null. */
function spanTarget(
  text: string,
  open: number,
): { end: number; label: string; url: string } | null {
  const close = text.indexOf('](', open)
  if (close === -1) return null
  const paren = text.indexOf(')', close + 2)
  if (paren === -1) return null
  return { end: paren + 1, label: text.slice(open + 1, close), url: text.slice(close + 2, paren) }
}

function parseInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let buffer = ''
  let index = 0
  const flush = (): void => {
    if (buffer !== '') {
      nodes.push(buffer)
      buffer = ''
    }
  }
  while (index < text.length) {
    const rest = text.slice(index)
    const key = `inline-${index}`
    const comment = COMMENT.exec(rest)
    if (comment !== null) {
      index += comment[0].length
      continue
    }
    if (rest.startsWith('`')) {
      const close = rest.indexOf('`', 1)
      if (close > 1) {
        flush()
        nodes.push(
          <code key={key} className="rounded-inner bg-surface-2 px-1 font-mono text-caption">
            {rest.slice(1, close)}
          </code>,
        )
        index += close + 1
        continue
      }
    }
    if (rest.startsWith('![')) {
      const target = spanTarget(rest, 1)
      if (target !== null) {
        flush()
        const url = safeUrl(target.url)
        nodes.push(
          url === null
            ? parseInline(target.label)
            : linkElement(url, target.label === '' ? url : target.label, key),
        )
        index += target.end
        continue
      }
    }
    if (rest.startsWith('[')) {
      const target = spanTarget(rest, 0)
      if (target !== null) {
        flush()
        const url = safeUrl(target.url)
        nodes.push(
          url === null
            ? parseInline(target.label)
            : linkElement(url, parseInline(target.label), key),
        )
        index += target.end
        continue
      }
    }
    const autolink = AUTOLINK.exec(rest)
    if (autolink !== null && autolink[1] !== undefined) {
      const url = safeUrl(autolink[1])
      if (url !== null) {
        flush()
        nodes.push(linkElement(url, url, key))
        index += autolink[0].length
        continue
      }
    }
    const bold = /^\*\*([\s\S]+?)\*\*/.exec(rest) ?? /^__([\s\S]+?)__/.exec(rest)
    if (bold !== null && bold[1] !== undefined) {
      flush()
      nodes.push(
        <strong key={key} className="font-semibold text-text">
          {parseInline(bold[1])}
        </strong>,
      )
      index += bold[0].length
      continue
    }
    const before = index === 0 ? '' : (text[index - 1] ?? '')
    const italic =
      /^\*([^\s*][^*]*?)\*/.exec(rest) ??
      (/(?:^|\W)_/.test(before + rest[0]) ? /^_([^\s_][^_]*?)_(?!\w)/.exec(rest) : null)
    if (italic !== null && italic[1] !== undefined) {
      flush()
      nodes.push(<em key={key}>{parseInline(italic[1])}</em>)
      index += italic[0].length
      continue
    }
    buffer += text[index] ?? ''
    index += 1
  }
  flush()
  return nodes
}

function headingTag(level: number): 'h4' | 'h5' | 'h6' {
  if (level <= 2) return 'h4'
  if (level === 3) return 'h5'
  return 'h6'
}

function listItem(text: string, key: string): ReactNode {
  const task = TASK.exec(text)
  if (task !== null && task[2] !== undefined) {
    const done = (task[1] ?? '') !== ' '
    return (
      <li key={key} className="break-words">
        <span aria-hidden="true">{done ? '☑ ' : '☐ '}</span>
        {parseInline(task[2])}
      </li>
    )
  }
  return (
    <li key={key} className="break-words">
      {parseInline(text)}
    </li>
  )
}

/** The synced body as sanitised Markdown blocks (see the module note). */
export function TicketMarkdown({ body }: { body: string }) {
  const lines = body.split(/\r?\n/)
  const blocks: ReactNode[] = []
  let index = 0
  let key = 0
  const nextKey = (): string => {
    key += 1
    return `block-${key}`
  }
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (line.trim() === '') {
      index += 1
      continue
    }
    const fence = FENCE.exec(line)
    if (fence !== null && fence[1] !== undefined) {
      const marker = fence[1][0] ?? '`'
      index += 1
      const code: string[] = []
      while (index < lines.length) {
        const current = lines[index] ?? ''
        if (FENCE.exec(current)?.[1]?.startsWith(marker) === true) {
          index += 1
          break
        }
        code.push(current)
        index += 1
      }
      blocks.push(
        <pre
          key={nextKey()}
          className="overflow-x-auto rounded-inner bg-surface-2 p-2 font-mono text-caption break-words whitespace-pre-wrap text-text-2"
        >
          <code>{code.join('\n')}</code>
        </pre>,
      )
      continue
    }
    const heading = HEADING.exec(line)
    if (heading !== null && heading[1] !== undefined && heading[2] !== undefined) {
      const Tag = headingTag(heading[1].length)
      blocks.push(
        <Tag key={nextKey()} className="text-body-sm font-semibold break-words text-text">
          {parseInline(heading[2])}
        </Tag>,
      )
      index += 1
      continue
    }
    if (RULE.test(line)) {
      blocks.push(<hr key={nextKey()} className="border-rule" />)
      index += 1
      continue
    }
    if (UNORDERED.test(line) || ORDERED.test(line)) {
      const ordered = ORDERED.test(line)
      const items: ReactNode[] = []
      while (index < lines.length) {
        const item = (ordered ? ORDERED : UNORDERED).exec(lines[index] ?? '')
        if (item === null || item[1] === undefined) break
        items.push(listItem(item[1], `item-${items.length}`))
        index += 1
      }
      blocks.push(
        ordered ? (
          <ol key={nextKey()} className="flex list-decimal flex-col gap-1 pl-5">
            {items}
          </ol>
        ) : (
          <ul key={nextKey()} className="flex list-disc flex-col gap-1 pl-5">
            {items}
          </ul>
        ),
      )
      continue
    }
    if (QUOTE.test(line)) {
      const parts: string[] = []
      while (index < lines.length) {
        const quoted = QUOTE.exec(lines[index] ?? '')
        if (quoted === null || quoted[1] === undefined) break
        parts.push(quoted[1])
        index += 1
      }
      blocks.push(
        <blockquote
          key={nextKey()}
          className="border-l-2 border-rule-strong pl-3 break-words whitespace-pre-wrap text-text-2"
        >
          {parseInline(parts.join('\n'))}
        </blockquote>,
      )
      continue
    }
    const parts: string[] = []
    while (index < lines.length) {
      const current = lines[index] ?? ''
      if (
        current.trim() === '' ||
        FENCE.test(current) ||
        HEADING.test(current) ||
        RULE.test(current) ||
        UNORDERED.test(current) ||
        ORDERED.test(current) ||
        QUOTE.test(current)
      ) {
        break
      }
      parts.push(current)
      index += 1
    }
    blocks.push(
      <p key={nextKey()} className="break-words whitespace-pre-wrap">
        {parseInline(parts.join('\n'))}
      </p>,
    )
  }
  return <div className="flex flex-col gap-2 text-body-sm text-text-2">{blocks}</div>
}
