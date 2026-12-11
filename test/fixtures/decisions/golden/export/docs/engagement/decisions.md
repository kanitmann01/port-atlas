# Decisions

| # | Date | Decision | Why it would surprise a newcomer |
|---|------|----------|----------------------------------|
| D1 | 2026-12-08 | Delivery is branch + PR per ticket `905b879`. | Parallel agents cannot share one working tree. |
| D2 | 2026-12-08 | See #35 and #59; merged as `ce4f73a`. | Two tickets in one row. |
| D70 | 2026-12-08 | **One canonical ask contract** (commit `888bc6b`). Resolved disagreements: `requestId` (not `correlationId`), `name` (not `displayName`), and #42's invented `type: 'sources' \| 'action' \| 'complete'` removed. | spec-reconciler; advisor's cross-PR drift warning. |
| D99 | 2026-12-10 | **#195 puts the packaged app icon on a solid dark canvas.** The face is inset on a full-bleed `#060609` background. | The owner reported the icon rendering white on white on macOS. |
