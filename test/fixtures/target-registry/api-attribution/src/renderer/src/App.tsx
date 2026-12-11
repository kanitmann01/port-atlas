import { useState } from 'react'
import { DeskView } from './desk-view'

const VIEWS = {
  desk: { label: 'Desk', hint: 'What needs you now' },
} as const

type ViewId = keyof typeof VIEWS

export function App(): JSX.Element {
  const [active] = useState<ViewId>('desk')
  return (
    <main>
      {active === 'desk' ? <DeskView /> : <DeskView />}
      <h1>{VIEWS[active].label}</h1>
    </main>
  )
}
