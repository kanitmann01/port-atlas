// repository: agent-desk
// path: frontend/src/agents/AgentsApp.tsx
// commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed
// lines: 1-40 (imports and the path predicate, trimmed)
import { Button } from '../components/Button';
import type { Agent } from './types';
import { agentOutcome } from './outcome';
import { RosterForm } from './roster';

export function isAgentsPath(pathname: string): boolean {
  return pathname === '/agents' || pathname.startsWith('/agents/');
}

export function AgentsApp({ agent }: { agent: Agent }) {
  return <Button onClick={() => agentOutcome(agent)}><RosterForm /></Button>;
}
