import { useState } from 'react'

const VIEWS = {
  desk: { label: 'Desk', hint: 'What needs you now' },
  settings: { label: 'Settings', hint: 'Endpoints, local data and models' },
} as const

type ViewId = keyof typeof VIEWS

const DeskView = (): JSX.Element => <section>Desk</section>

export function App(): JSX.Element {
  const [active] = useState<ViewId>('desk')
  return (
    <main>
      {active === 'desk' ? <DeskView /> : <GhostView />}
      <h1>{VIEWS[active].label}</h1>
    </main>
  )
}
