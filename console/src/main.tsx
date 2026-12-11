import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { ApiError, createApiClient } from './api/client'
import './index.css'

const container = document.getElementById('root')
if (!container) {
  throw new Error('The console needs a #root element to mount into')
}

const api = createApiClient()
const root = createRoot(container)

/**
 * The handshake: the token arrives in the URL fragment, so it is never in a
 * request line, a server log or a Referer header. It is exchanged once for the
 * session cookie, then removed from the address bar.
 */
async function start(): Promise<void> {
  const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  const token = fragment.get('token')
  if (token !== null) {
    try {
      await api.exchangeToken(token)
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
    } catch (error) {
      const code = error instanceof ApiError ? error.code : 'CONSOLE_TOKEN_INVALID'
      const message = error instanceof Error ? error.message : String(error)
      root.render(
        <StrictMode>
          <main className="p-8 text-text">
            <h1 className="text-heading font-semibold">The console session did not start</h1>
            <p className="mt-2 text-body-sm text-muted">{message}</p>
            <p className="mt-1 font-mono text-body-sm">{code}</p>
            <p className="mt-2 text-body-sm text-muted">
              Run atlas serve again and open the URL it prints.
            </p>
          </main>
        </StrictMode>,
      )
      return
    }
  }
  root.render(
    <StrictMode>
      <App api={api} />
    </StrictMode>,
  )
}

void start()
