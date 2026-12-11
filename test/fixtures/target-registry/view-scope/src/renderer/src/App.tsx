import { useState } from 'react'

const VIEWS = {
  desk: { label: 'Desk', hint: 'What needs you now' },
  settings: { label: 'Settings', hint: 'Endpoints, local data and models' },
} as const

type ViewId = keyof typeof VIEWS

const DeskView = (): JSX.Element => <section>Desk</section>
const SettingsView = (): JSX.Element => <section>Settings</section>

export function App(): JSX.Element {
  const [active] = useState<ViewId>('desk')
  const [layout] = useState('desk')
  const view = VIEWS[active]
  const panel = layout === 'desk' ? <DeskView /> : <SettingsView />
  return (
    <main>
      <h1>{view.label}</h1>
      {panel}
      {active === 'desk' ? <DeskView /> : <SettingsView />}
    </main>
  )
}
