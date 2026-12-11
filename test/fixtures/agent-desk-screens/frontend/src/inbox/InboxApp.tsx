// repository: agent-desk
// path: frontend/src/inbox/InboxApp.tsx
// commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed
// lines: 1-20 (trimmed)
import { inboxModel } from './model';

export function isInboxPath(pathname: string): boolean {
  return pathname === '/inbox' || pathname.startsWith('/inbox/');
}

export function InboxApp() {
  return inboxModel().length;
}
