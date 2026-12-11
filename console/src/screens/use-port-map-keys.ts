import { type RefObject, useEffect } from 'react'
import type { GraphNode } from '../api/types.ts'
import type { ScreenKeyHandler } from '../shell/screen-props.ts'

export interface PortMapKeysProps {
  rows: readonly GraphNode[]
  selected: number
  scrollRef: RefObject<HTMLDivElement | null>
  keyHandler: RefObject<ScreenKeyHandler | null>
  scrollToIndex(index: number): void
  onSelect(index: number): void
  onPeek(nodeId: string): void
  onOpen(nodeId: string): void
}

/** Registers the list's j, k, Space and Enter keys with the shell while mounted. */
export function usePortMapKeys(props: PortMapKeysProps): void {
  const { rows, selected, scrollRef, keyHandler, scrollToIndex, onSelect, onPeek, onOpen } = props
  useEffect(() => {
    keyHandler.current = {
      move: (delta) => {
        if (rows.length === 0) return
        const next = Math.min(Math.max(selected + delta, 0), rows.length - 1)
        onSelect(next)
        scrollToIndex(next)
        scrollRef.current?.focus()
      },
      peek: () => {
        const node = rows[selected]
        if (node !== undefined) onPeek(node.id)
      },
      open: () => {
        const node = rows[selected]
        if (node !== undefined) onOpen(node.id)
      },
    }
    return () => {
      keyHandler.current = null
    }
  })
}
