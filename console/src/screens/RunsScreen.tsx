import type { ScreenProps } from '../shell/screen-props.ts'
import { RunsBrowser } from './RunsBrowser.tsx'

/**
 * The runs destination (ticket #99): the job history screen over the jobs
 * list route. Unlike the placeholder it replaced, Runs reads real history
 * whether or not a build exists yet; the first-run state is the empty
 * history itself, handled inside the browser.
 */
export function RunsScreen(props: ScreenProps) {
  return <RunsBrowser {...props} />
}
