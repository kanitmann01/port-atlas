export function useMail(load: () => void): void {
  window.desk?.onMailChanged?.(load)
}
