// repository: agent-desk
// path: frontend/src/agents/outcome.ts
// commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed
// lines: 1-12 (trimmed)
import type { Agent } from './types';

export function agentOutcome(agent: Agent): string {
  return agent.outcome;
}
