export function DeskView(): JSX.Element {
  return (
    <button type="button" onClick={() => void window.desk.getBrief()}>
      Brief
    </button>
  )
}
