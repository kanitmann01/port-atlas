export function DeskView(): JSX.Element {
  return (
    <button type="button" onClick={() => void window.other.getBrief()}>
      Other
    </button>
  )
}
