import { useState } from 'react'
import { DeskView } from './desk-view'
import { InboxView } from './inbox-view'
import { SettingsView } from './settings-view'

const VIEWS = {
  desk: { label: 'Desk', hint: 'What needs you now' },
  inbox: { label: 'Inbox', hint: 'Messages and requests' },
  settings: { label: 'Settings', hint: 'Endpoints, local data and models' },
} as const

type ViewId = keyof typeof VIEWS

export function App(): JSX.Element {
  const [active] = useState<ViewId>('desk')
  return (
    <main>
      {active === 'desk' ? <DeskView /> : active === 'inbox' ? <InboxView /> : <SettingsView />}
      <h1>{VIEWS[active].label}</h1>
    </main>
  )
}
