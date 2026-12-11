# Decisions

| # | Date | Decision | Why it would surprise a newcomer |
|---|------|----------|----------------------------------|
| D1 | 2026-12-10 | Port Atlas adopts its own condensed design master (`docs/design-language.md`) instead of nexuus-bot's, with the token names and Unkey values copied from nexuus-bot's `src/renderer/src/index.css`. | The console is a different product: it tracks the port rather than being the port, so its views (work queues, ledgers, explorers, job history) need rules nexuus-bot's desk does not have, while sharing the same palette so the eye moves between the two apps. |
| D2 | 2026-12-11 | A workspace keeps its tracked registry in `registry/` and its ignored cache in `.atlas/`, not in the spec table's `.cache/`. | This repository's `.cache/` is the working area for agent worktrees and drafts, so a cache clean must never touch it; `.atlas/` is the workspace's own, self-ignored folder. |
| D3 | 2026-12-11 | The repository names are constants of the product: the source is always `agent-desk` and the target always `nexuus-bot`, whatever the folders holding them are called. | The graph contracts, node ids and build metadata are keyed by these two names, so deriving them from a folder name would let a workspace initialise and then fail deep inside the build.
