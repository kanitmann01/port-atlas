import { useEffect } from 'react'

export function SettingsView(): JSX.Element {
  useEffect(() => {
    void window.desk.listSettings()
  }, [])
  return <section>Settings</section>
}
