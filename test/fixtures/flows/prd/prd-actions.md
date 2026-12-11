---
repository: agent-desk
path: docs/PRD.md
commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed
lines: 84-90
---
## 5. Action inventory (object, scope, consequence, reversibility)

| # | Action | Object | Scope | Consequence | Reversible | Pattern (rules) |
|---|---|---|---|---|---|---|
| A1 | Add plugin (wizard commit) | plugin | 1 plugin | gains exactly the declared read-only capabilities; runs on cadence | Yes (disable/uninstall) | Review step + one consolidated approval; no second confirm (`rule/name-object-scope-consequence`, `rule/irreversible-action-safeguard`, `rule/destructive-proportional`) |
| A2 | Remove widget | widget instance | 1 card | hidden; config and data kept | Yes | Act immediately + undo toast; honest because widget config is recoverable in the widget library (`rule/undo-only-when-honest`) |
| A3 | Uninstall plugin | plugin | 1 plugin | code and schedules removed; plugin data kept | Yes | No confirm; data preserved |
