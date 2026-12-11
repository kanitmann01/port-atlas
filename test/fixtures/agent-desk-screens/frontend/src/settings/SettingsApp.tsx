// repository: agent-desk
// path: frontend/src/settings/SettingsApp.tsx
// commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed
// lines: 1-16 (trimmed)
import { isSettingsPath } from './router';
import { Preferences } from './sections/Preferences';

export function SettingsApp({ pathname }: { pathname: string }) {
  return isSettingsPath(pathname) ? <Preferences /> : null;
}
