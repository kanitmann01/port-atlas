import { useEffect } from 'react'

export function InboxView(): JSX.Element {
  useEffect(() => {
    void window.desk.listInbox()
  }, [])
  return <section>Inbox</section>
}
