import type { ComponentType } from 'react'
import type { Job, StatusReport } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { NodePage } from '../screens/NodePage.tsx'
import { ProofDetailScreen } from '../screens/ProofDetailScreen.tsx'
import type { Density } from './density.ts'
import { PeekPanel } from './PeekPanel.tsx'
import { StaleBanner } from './StaleBanner.tsx'
import type { ScreenProps } from './screen-props.ts'
import type { Peek } from './use-peek.ts'

export interface WorkAreaProps {
  screen: ComponentType<ScreenProps>
  screenProps: ScreenProps
  status: StatusReport | null
  job: Job | null
  startBuild(): void
  density: Density
  peek: Peek
  /** The proof detail full-screen route item (ticket #96), or null. */
  proofItemId: string | null
  onCloseProof(): void
  /** Remounts the active screen on navigation (ticket 21); absent keeps the screen. */
  viewKey?: number | undefined
  /** Why a link value fell back to a safe view, or null (ticket 21). */
  urlNotice?: string | null | undefined
  onDismissUrlNotice?: (() => void) | undefined
}

/**
 * The work area: the stale banner, the active screen or one of the two
 * full-screen routes (the focused node page, the proof record), and the
 * peek. The proof record is a route of its own in this container, in
 * place of the destination screen: never a panel, drawer or modal. The
 * destination screen stays mounted under the focused node page (ticket
 * 122), hidden, so Back returns to the exact list level it was opened
 * from instead of a fresh entry.
 */
export function WorkArea(props: WorkAreaProps) {
  const { screen: ActiveScreen, screenProps, status, job, startBuild, density } = props
  const { peek, focused, focusedStack, setPeek, fetchNode, openFocused, retryFocused } = props.peek
  const { back, crumbTo } = props.peek
  const trail = focusedStack.map((entry) => ({
    id: entry.id,
    label: entry.detail?.node.label ?? entry.id,
  }))
  return (
    <div className="relative flex min-h-0 min-w-0">
      <main
        data-density={density === 'default' ? undefined : density}
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        {status === null ? null : <StaleBanner status={status} job={job} onRebuild={startBuild} />}
        {props.urlNotice === null || props.urlNotice === undefined ? null : (
          <p
            role="note"
            className="flex flex-wrap items-center gap-2 border-b border-rule bg-surface-2 px-6 py-2 text-body-sm text-text-2 max-[1000px]:px-4"
          >
            <span className="min-w-0 flex-1">{props.urlNotice}</span>
            {props.onDismissUrlNotice === undefined ? null : (
              <Button variant="quiet" onClick={props.onDismissUrlNotice}>
                Dismiss link note
              </Button>
            )}
          </p>
        )}
        <div className="min-h-0 flex-1 overflow-auto">
          {props.proofItemId !== null ? (
            <ProofDetailScreen
              api={screenProps.api}
              itemId={props.proofItemId}
              onBack={props.onCloseProof}
            />
          ) : (
            <>
              <div hidden={focused !== null} className="h-full">
                <ActiveScreen key={props.viewKey ?? 0} {...screenProps} />
              </div>
              {focused === null ? null : (
                <NodePage
                  api={screenProps.api}
                  detail={focused.detail}
                  error={focused.error}
                  trail={trail}
                  backLabel={focusedStack.length <= 1 ? 'Back to list' : 'Back'}
                  onBack={back}
                  onCrumb={crumbTo}
                  onOpen={openFocused}
                  onRetry={() => void retryFocused()}
                  onOpenProof={screenProps.onOpenProof}
                  onRefreshCounts={screenProps.onRefreshCounts}
                />
              )}
            </>
          )}
        </div>
      </main>
      {peek === null ? null : (
        <PeekPanel
          api={screenProps.api}
          state={peek}
          onClose={() => setPeek(null)}
          onOpen={(id) => void fetchNode(id, setPeek)}
          onRetry={() => void fetchNode(peek.id, setPeek)}
          onPromote={() => openFocused(peek.id)}
          onOpenProof={screenProps.onOpenProof}
          onRefreshCounts={screenProps.onRefreshCounts}
        />
      )}
    </div>
  )
}
