import { useState } from 'react'

const VIEWS = {
  desk: { label: 'Desk', hint: 'What needs you now' },
  inbox: { label: 'Inbox', hint: 'Messages and requests' },
  settings: { label: 'Settings', hint: 'Endpoints, local data and models' },
} as const

type ViewId = keyof typeof VIEWS

const DeskView = (): JSX.Element => <section>Desk</section>
const InboxView = (): JSX.Element => <section>Inbox</section>
const SettingsView = (): JSX.Element => <section>Settings</section>

export function App(): JSX.Element {
  const [active] = useState<ViewId>('desk')
  return (
    <main>
      {active === 'desk' ? <DeskView /> : active === 'inbox' ? <InboxView /> : <SettingsView />}
      <h1>{VIEWS[active].label}</h1>
    </main>
  )
}
