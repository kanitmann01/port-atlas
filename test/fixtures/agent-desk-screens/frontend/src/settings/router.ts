// repository: agent-desk
// path: frontend/src/settings/router.ts
// commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed
// lines: 1-10 (trimmed)
export const SETTINGS_PATH = '/settings';

export function isSettingsPath(pathname: string): boolean {
  return pathname === SETTINGS_PATH || pathname.startsWith(`${SETTINGS_PATH}/`);
}
