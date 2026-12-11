import { useEffect, useState } from 'react'

export function App(): JSX.Element {
  const [version, setVersion] = useState<string | null>(null)
  useEffect(() => {
    void window.desk.getVersion().then((result) => {
      if (result.ok) setVersion(result.data.version)
    })
    void window.desk.listInbox()
  }, [])
  return <main>{version}</main>
}
