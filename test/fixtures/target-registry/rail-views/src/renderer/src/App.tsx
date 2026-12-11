import { useState } from 'react'

const VIEWS = {
  desk: { label: 'Desk', hint: 'What needs you now' },
  inbox: { label: 'Inbox', hint: 'Messages and requests' },
  settings: { label: 'Settings', hint: 'Endpoints, local data and models' },
} as const

type ViewId = keyof typeof VIEWS

export function App(): JSX.Element {
  const [active, setActive] = useState<ViewId>('desk')
  const view = VIEWS[active]
  return (
    <main>
      <h1>{view.label}</h1>
      <p>{view.hint}</p>
    </main>
  )
}
