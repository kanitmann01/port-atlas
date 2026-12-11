/**
 * The pending dot: a job is queued or running. Shape plus the phase word
 * beside it, never colour alone.
 */
export function PendingDot() {
  return (
    <span
      aria-hidden="true"
      data-testid="pending-dot"
      className="inline-block h-1.5 w-1.5 flex-none rounded-full bg-text-2 motion-safe:animate-pulse"
    />
  )
}
