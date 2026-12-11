import { useEffect, useState } from 'react'

export function DeskView(): JSX.Element {
  const [brief, setBrief] = useState<string | null>(null)
  useEffect(() => {
    void window.desk.getBrief().then((result) => {
      if (result.ok) setBrief(result.data.headline)
    })
  }, [])
  return <section>{brief}</section>
}
