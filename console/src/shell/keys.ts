import type { DestinationId } from './destination-ids.ts'

/** The g chord: one lowercase letter per destination. */
export const CHORDS: Record<string, DestinationId> = {
  o: 'overview',
  i: 'items',
  b: 'board',
  m: 'map',
  e: 'features',
  f: 'flows',
  c: 'checklist',
  t: 'tickets',
  r: 'review',
  n: 'runs',
}

/** The chord letter that reaches a destination (the inverse of CHORDS). */
export function chordFor(destination: DestinationId): string {
  for (const [letter, id] of Object.entries(CHORDS)) {
    if (id === destination) return letter
  }
  return ''
}

export function destinationForChord(letter: string): DestinationId | null {
  return CHORDS[letter.toLowerCase()] ?? null
}

export interface KeyInput {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
}

export interface KeyContext {
  /** A `g` was pressed and the next letter is a destination chord. */
  chordPending: boolean
  /** The event target is a text field, so shortcuts must not fire. */
  typing: boolean
  /** A palette, help sheet or other overlay is open. */
  overlayOpen: boolean
}

export type KeyAction =
  | { type: 'none' }
  | { type: 'chord' }
  | { type: 'navigate'; destination: DestinationId }
  | { type: 'palette' }
  | { type: 'search' }
  | { type: 'help' }
  | { type: 'escape' }
  | { type: 'move'; delta: 1 | -1 }
  | { type: 'peek' }
  | { type: 'open' }

export const NO_ACTION: KeyAction = { type: 'none' }

/**
 * The whole key model as one pure decision, so the shell stays a dispatcher:
 * Ctrl/Cmd+K opens the palette anywhere, Escape always closes the top layer,
 * typing swallows shortcuts, and an open overlay leaves only Escape.
 */
export function resolveKey(input: KeyInput, context: KeyContext): KeyAction {
  if ((input.ctrlKey === true || input.metaKey === true) && input.key.toLowerCase() === 'k') {
    return { type: 'palette' }
  }
  if (input.key === 'Escape') return { type: 'escape' }
  if (context.typing) return NO_ACTION
  if (context.overlayOpen) return NO_ACTION
  if (context.chordPending) {
    const destination = destinationForChord(input.key)
    return destination === null ? NO_ACTION : { type: 'navigate', destination }
  }
  switch (input.key) {
    case 'g':
      return { type: 'chord' }
    case '?':
      return { type: 'help' }
    case '/':
      return { type: 'search' }
    case 'j':
    case 'ArrowDown':
      return { type: 'move', delta: 1 }
    case 'k':
    case 'ArrowUp':
      return { type: 'move', delta: -1 }
    case ' ':
      return { type: 'peek' }
    case 'Enter':
      return { type: 'open' }
    default:
      return NO_ACTION
  }
}
