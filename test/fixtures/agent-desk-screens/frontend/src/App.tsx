// repository: agent-desk
// path: frontend/src/App.tsx
// commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed
// lines: 13-19, 53-59, 276-290 (imports, predicates and shell branches, trimmed)
import MarketplaceApp from './marketplace/MarketplaceApp';
import AgentsApp, { isAgentsPath } from './agents/AgentsApp';
import InboxApp, { isInboxPath } from './inbox/InboxApp';
import SettingsApp from './settings/SettingsApp';
import { isSettingsPath } from './settings/router';
import CalendarApp from './calendar/CalendarApp';

/** True for `/marketplace` and every path below it. */
function isMarketplacePath(pathname: string): boolean {
  return pathname === '/marketplace' || pathname.startsWith('/marketplace/');
}

/** The calendar owns its surface. */
function isCalendarPath(pathname: string): boolean {
  return pathname === '/calendar';
}

export default function App() {
  if (isAgentsPath(pathname)) return <AgentsApp />;
  if (isInboxPath(pathname)) return <InboxApp />;
  if (isSettingsPath(pathname)) return <SettingsApp />;
  if (isCalendarPath(pathname)) return <CalendarApp />;
  return isMarketplacePath(pathname) ? <MarketplaceApp /> : <DashboardApp />;
}

/** The dashboard: the default surface, declared here like the real shell. */
function DashboardApp() {
  return null;
}
