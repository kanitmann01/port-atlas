---
repository: agent-desk
path: docs/tickets/deck-async/01-presentation-timeout-default.md
commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed
lines: 1-14
---
# 01: Presentation timeout default 120s, env fallback

**What to build:** A presentation model call waits up to 120 seconds by default. AGENTDESK_PRESENTATION_TIMEOUT_S applies only when no value has been saved. A saved value wins. An invalid or non-positive value falls back to 120.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] With no saved row and no env, a presentation call receives 120.
- [ ] With AGENTDESK_PRESENTATION_TIMEOUT_S=90 and no saved row, it receives 90.
- [ ] With a saved row of 45, it receives 45 even when env is set.
- [ ] Invalid env values fall back to 120.
- [ ] The save range (5 to 300) is unchanged.
- [ ] Settings copy that says the default is 30 now says 120.
