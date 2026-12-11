export function App(): JSX.Element {
  return (
    <main>
      <button type="button" onClick={() => void window.desk.known()}>
        Known
      </button>
      <button type="button" onClick={() => void window.desk.missing()}>
        Missing
      </button>
    </main>
  )
}
