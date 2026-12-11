import { type Dispatch, type SetStateAction, useCallback, useState } from 'react'
import type { ApiClient, ApiError } from '../api/client.ts'
import type { PeekState } from './PeekPanel.tsx'

export interface Peek {
  peek: PeekState | null
  focused: PeekState | null
  setPeek: Dispatch<SetStateAction<PeekState | null>>
  setFocused: Dispatch<SetStateAction<PeekState | null>>
  fetchNode(id: string, set: Dispatch<SetStateAction<PeekState | null>>): Promise<void>
  togglePeek(id: string): void
  openFocused(id: string): void
  close(): void
}

/**
 * The peek and the focused page: one fetch fills whichever is open, and each
 * action keeps the other one in step, exactly as the shell's panels expect.
 */
export function usePeek(api: ApiClient): Peek {
  const [peek, setPeek] = useState<PeekState | null>(null)
  const [focused, setFocused] = useState<PeekState | null>(null)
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
      void fetchNode(id, setFocused)
    },
    [fetchNode],
  )
  const close = useCallback(() => {
    setPeek(null)
    setFocused(null)
  }, [])
  return {
    peek,
    focused,
    setPeek,
    setFocused,
    fetchNode,
    togglePeek,
    openFocused,
    close,
  }
}
