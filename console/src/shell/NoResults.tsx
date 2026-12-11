import { Button } from './controls/Button.tsx'
import { StatePanel } from './StatePanel.tsx'

/** The no-results state: what was filtered, and one clear action. */
export function NoResults({
  title,
  description,
  onClear,
  clearLabel = 'Clear filters',
}: {
  title: string
  description: string
  onClear(): void
  clearLabel?: string
}) {
  return (
    <StatePanel title={title} actions={<Button onClick={onClear}>{clearLabel}</Button>}>
      <p className="max-w-[52ch] text-body-sm text-muted">{description}</p>
    </StatePanel>
  )
}
