# Decisions

| # | Date | Decision | Why it would surprise a newcomer |
|---|------|----------|----------------------------------|
| D1 | 2026-12-10 | Port Atlas adopts its own condensed design master (`docs/design-language.md`) instead of nexuus-bot's, with the token names and Unkey values copied from nexuus-bot's `src/renderer/src/index.css`. | The console is a different product: it tracks the port rather than being the port, so its views (work queues, ledgers, explorers, job history) need rules nexuus-bot's desk does not have, while sharing the same palette so the eye moves between the two apps. |
