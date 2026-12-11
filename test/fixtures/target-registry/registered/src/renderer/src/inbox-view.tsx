export function InboxView(): JSX.Element {
  return (
    <button type="button" onClick={() => void window.desk.listInbox()}>
      Inbox
    </button>
  )
}
