import { useState } from 'react'
import { DeskView } from './desk-view'
import { InboxView } from './inbox-view'

const VIEWS = {
  desk: { label: 'Desk', hint: 'What needs you now' },
  inbox: { label: 'Inbox', hint: 'Messages and requests' },
} as const

type ViewId = keyof typeof VIEWS

export function App(): JSX.Element {
  const [active] = useState<ViewId>('desk')
  return (
    <main>
      {active === 'desk' ? <DeskView /> : <InboxView />}
      <h1>{VIEWS[active].label}</h1>
    </main>
  )
}
