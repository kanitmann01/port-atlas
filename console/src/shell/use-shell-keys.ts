import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from 'react'
import type { DestinationId } from './destination-ids.ts'
import { type KeyAction, resolveKey } from './keys.ts'
import type { PeekState } from './PeekPanel.tsx'
import type { ScreenKeyHandler } from './screen-props.ts'
import type { Peek } from './use-peek.ts'

export interface ShellKeys {
  paletteOpen: boolean
  searchOpen: boolean
  helpOpen: boolean
  openPalette(): void
  closePalette(): void
  openSearch(): void
  closeSearch(): void
  openHelp(): void
  closeHelp(): void
}

export interface ShellKeysProps {
  peek: Peek
  goTo(destination: DestinationId): void
  keyHandler: RefObject<ScreenKeyHandler | null>
}

interface KeyActionContext {
  event: KeyboardEvent
  chordPending: boolean
  paletteOpen: boolean
  searchOpen: boolean
  helpOpen: boolean
  peek: PeekState | null
  focused: PeekState | null
  goTo(destination: DestinationId): void
  keyHandler: RefObject<ScreenKeyHandler | null>
  chordTimer: RefObject<ReturnType<typeof setTimeout> | null>
  setPaletteOpen: Dispatch<SetStateAction<boolean>>
  setSearchOpen: Dispatch<SetStateAction<boolean>>
  setHelpOpen: Dispatch<SetStateAction<boolean>>
  setChordPending: Dispatch<SetStateAction<boolean>>
  setPeek: Dispatch<SetStateAction<PeekState | null>>
  back(): void
}

/** Applies one resolved key action to the shell's layers. */
function handleKeyAction(action: KeyAction, context: KeyActionContext): void {
  const { event } = context
  switch (action.type) {
    case 'none':
      return
    case 'palette':
      event.preventDefault()
      context.setPaletteOpen((open) => !open)
      context.setSearchOpen(false)
      context.setHelpOpen(false)
      return
    case 'search':
      event.preventDefault()
      context.setSearchOpen((open) => !open)
      context.setPaletteOpen(false)
      context.setHelpOpen(false)
      return
    case 'escape':
      event.preventDefault()
      if (context.paletteOpen) context.setPaletteOpen(false)
      else if (context.searchOpen) context.setSearchOpen(false)
      else if (context.helpOpen) context.setHelpOpen(false)
      else if (context.peek !== null) context.setPeek(null)
      else if (context.focused !== null) context.back()
      else context.setChordPending(false)
      return
    case 'help':
      event.preventDefault()
      context.setHelpOpen((open) => !open)
      context.setPaletteOpen(false)
      context.setSearchOpen(false)
      return
    case 'chord':
      event.preventDefault()
      context.setChordPending(true)
      if (context.chordTimer.current !== null) clearTimeout(context.chordTimer.current)
      context.chordTimer.current = setTimeout(() => context.setChordPending(false), 1500)
      return
    case 'navigate':
      event.preventDefault()
      context.setChordPending(false)
      context.goTo(action.destination)
      return
    case 'move':
      // The list under a focused node page is hidden (ticket 122): its keys sleep.
      if (context.focused !== null) return
      event.preventDefault()
      context.keyHandler.current?.move(action.delta)
      return
    case 'peek':
      if (context.focused !== null) return
      event.preventDefault()
      context.keyHandler.current?.peek()
      return
    case 'open':
      if (context.focused !== null) return
      event.preventDefault()
      context.keyHandler.current?.open()
  }
}

/**
 * The shell's key model: it owns the overlay and chord state, resolves each
 * key press through keys.ts and applies the action to the open layers.
 */
export function useShellKeys(props: ShellKeysProps): ShellKeys {
  const { goTo, keyHandler } = props
  const { peek, focused, setPeek, back } = props.peek
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [chordPending, setChordPending] = useState(false)
  const chordTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (chordTimer.current !== null) clearTimeout(chordTimer.current)
    },
    [],
  )
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null
      const typing =
        target !== null &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)
      const action = resolveKey(
        { key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey },
        { chordPending, typing, overlayOpen: paletteOpen || searchOpen || helpOpen },
      )
      handleKeyAction(action, {
        event,
        chordPending,
        paletteOpen,
        searchOpen,
        helpOpen,
        peek,
        focused,
        goTo,
        keyHandler,
        chordTimer,
        setPaletteOpen,
        setSearchOpen,
        setHelpOpen,
        setChordPending,
        setPeek,
        back,
      })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    chordPending,
    paletteOpen,
    searchOpen,
    helpOpen,
    peek,
    focused,
    goTo,
    keyHandler,
    setPeek,
    back,
  ])
  return {
    paletteOpen,
    searchOpen,
    helpOpen,
    openPalette: () => setPaletteOpen(true),
    closePalette: () => setPaletteOpen(false),
    openSearch: () => setSearchOpen(true),
    closeSearch: () => setSearchOpen(false),
    openHelp: () => setHelpOpen(true),
    closeHelp: () => setHelpOpen(false),
  }
}
