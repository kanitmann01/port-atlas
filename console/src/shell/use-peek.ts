import { type Dispatch, type SetStateAction, useCallback, useState } from 'react'
import type { ApiClient, ApiError } from '../api/client.ts'
import type { NodeDetail } from '../api/types.ts'
import type { PeekState } from './PeekPanel.tsx'

export interface Peek {
  peek: PeekState | null
  /** The focused node page stack, oldest first; the top entry is the open page. */
  focusedStack: PeekState[]
  /** The top of the focused stack, or null when no node page is open. */
  focused: PeekState | null
  setPeek: Dispatch<SetStateAction<PeekState | null>>
  fetchNode(id: string, set: Dispatch<SetStateAction<PeekState | null>>): Promise<void>
  togglePeek(id: string): void
  openFocused(id: string): void
  /** Open a full node page from a detail already read (deep link resolution). */
  openFocusedDetail(detail: NodeDetail): void
  /** Refetch the current focused page (its retry action). */
  retryFocused(): Promise<void>
  /** Pop one level: back one page, or off the stack at level 1 (ticket 122). */
  back(): void
  /** Return to a breadcrumb level: -1 is the list, otherwise the stack index. */
  crumbTo(index: number): void
  close(): void
}

/** Replace the data of the topmost stack entry for one id. */
function updateStack(
  stack: PeekState[],
  id: string,
  next: (entry: PeekState) => PeekState,
): PeekState[] {
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const entry = stack[index]
    if (entry !== undefined && entry.id === id) {
      return stack.map((item, itemIndex) => (itemIndex === index ? next(item) : item))
    }
  }
  return stack
}

/**
 * The peek and the focused pages: one fetch fills whichever is open, and each
 * action keeps the other one in step, exactly as the shell's panels expect.
 * The focused page is a stack (ticket 122): opening a node from a node page
 * pushes one level, Back pops one level, and at level 1 Back returns to the
 * list the page was opened from.
 */
export function usePeek(api: ApiClient): Peek {
  const [peek, setPeek] = useState<PeekState | null>(null)
  const [focusedStack, setFocusedStack] = useState<PeekState[]>([])
  const fetchNode = useCallback(
    async (id: string, set: Dispatch<SetStateAction<PeekState | null>>) => {
      set({ id, detail: null, error: null })
      try {
        const detail = await api.node(id)
        set((current) => (current?.id === id ? { id, detail, error: null } : current))
      } catch (error) {
        set((current) =>
          current?.id === id ? { id, detail: null, error: error as ApiError } : current,
        )
      }
    },
    [api],
  )
  const fetchInto = useCallback(
    async (id: string): Promise<void> => {
      try {
        const detail = await api.node(id)
        setFocusedStack((stack) => updateStack(stack, id, () => ({ id, detail, error: null })))
      } catch (error) {
        setFocusedStack((stack) =>
          updateStack(stack, id, (entry) => ({ ...entry, detail: null, error: error as ApiError })),
        )
      }
    },
    [api],
  )
  const togglePeek = useCallback(
    (id: string) => {
      if (peek?.id === id) {
        setPeek(null)
        return
      }
      void fetchNode(id, setPeek)
    },
    [peek?.id, fetchNode],
  )
  const openFocused = useCallback(
    (id: string) => {
      setPeek(null)
      setFocusedStack((stack) => [...stack, { id, detail: null, error: null }])
      void fetchInto(id)
    },
    [fetchInto],
  )
  const openFocusedDetail = useCallback((detail: NodeDetail) => {
    setPeek(null)
    setFocusedStack((stack) => [...stack, { id: detail.node.id, detail, error: null }])
  }, [])
  const retryFocused = useCallback(async (): Promise<void> => {
    const top = focusedStack[focusedStack.length - 1]
    if (top === undefined) return
    setFocusedStack((stack) =>
      updateStack(stack, top.id, () => ({ id: top.id, detail: null, error: null })),
    )
    await fetchInto(top.id)
  }, [focusedStack, fetchInto])
  const back = useCallback(() => {
    setFocusedStack((stack) => stack.slice(0, -1))
  }, [])
  const crumbTo = useCallback((index: number) => {
    setFocusedStack((stack) => (index < 0 ? [] : stack.slice(0, index + 1)))
  }, [])
  const close = useCallback(() => {
    setPeek(null)
    setFocusedStack([])
  }, [])
  return {
    peek,
    focusedStack,
    focused: focusedStack[focusedStack.length - 1] ?? null,
    setPeek,
    fetchNode,
    togglePeek,
    openFocused,
    openFocusedDetail,
    retryFocused,
    back,
    crumbTo,
    close,
  }
}
