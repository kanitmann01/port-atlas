import { isAssistantPath } from './assistant/AssistantApp'
import { isInboxPath } from './inbox/InboxApp'
import { useState } from 'react'

function isMarketplacePath(pathname: string): boolean {
  return pathname === '/marketplace' || pathname.startsWith('/marketplace/')
}

export default function App() {
  const [pathname] = useState(() => window.location.pathname)
  if (isInboxPath(pathname)) return <InboxApp />
  if (isAssistantPath(pathname)) return <AssistantApp />
  return isMarketplacePath(pathname) ? <MarketplaceApp /> : <DashboardApp />
}
