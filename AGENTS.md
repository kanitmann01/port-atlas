# AGENTS.md

Port Atlas is a local-first migration framework for the agent-desk to nexuus-bot port: a knowledge graph of both repositories, a reviewable "this ports to that" map, a tracker against GitHub issues in nexuus-bot, and a checklist that coding agents tick over MCP.

## Stack

TypeScript run natively on Node 22.12 or newer (no build step for Node-side code, erasable syntax only, relative imports carry the `.ts` extension). Hono API server bound to 127.0.0.1 with a per-launch token exchanged for an HttpOnly cookie. React 19 console built with Vite and Tailwind 4, design tokens only. SQLite through better-sqlite3 with hand-written migrations. zod at every boundary. Vitest and Testing Library, Playwright for end-to-end. Biome. pnpm.

## Dev rules

The rule set vendored by the sibling at `../nexuus-bot/docs/agents/rules/` applies: `coding-style.md`, `react-frontend.md`, `nodejs.md`, `security.md`, `release.md`, `testing.md`, `git-workflow.md`, `patterns.md`, `performance.md`, `agents.md`. Where a rule conflicts with this file or the ticket, the ticket wins; flag the conflict in the pull request.

This repository adds:

- Biome stays clean: single quotes, no semicolons, 2-space indent, line width 100, trailing commas.
- No scratch files in the tree; temporary files go to the gitignored `.cache/`.
- Never write inside `../agent-desk` or `../nexuus-bot`; read them only.
- A swarm run never executes inside those two repositories: the working directory of a run is its run folder.
- Every screen uses tokens only and covers its states: first-run, skeleton, no-results, error, stale.
- No em dashes in prose, comments, commit messages or docs.

## Agent skills

### Issue tracker

GitHub issues in this repository. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage labels. See `docs/agents/triage-labels.md`.

### Domain docs

Decisions live in `docs/decisions.md`; the product spec and its tickets are issues in this repository's tracker.

### Design standards

`docs/design-language.md` is the design master; `console/src/index.css` holds its tokens; `prototypes/` holds the reviewed prototype. For any HTML design or prototype work, load the `design` skill first.

## Dependencies

- **License rule (enterprise requirement):** new dependencies must be MIT licensed; check each licence and obtain owner approval for non-MIT dependencies, with dual-licensed packages counting if MIT is an option. Record approved exceptions in `licensing-exceptions.json`; GPL, LGPL, AGPL, SSPL and Commons Clause are prohibited, and MPL-style copyleft is forbidden except where explicitly approved as build-only.
- **Do not reinvent the wheel:** when a maintained open-source component (or a whole app, or a piece of one) on GitHub solves the need, adopt it instead of writing it by hand - as long as it does not bloat the application. Prefer a small, focused component over a large framework; if adopting something large, justify the size in the PR.
- Approved exceptions live in `licensing-exceptions.json`; the gate is `pnpm check:licenses`.

## Commits

Every commit is authored and committed by the `kanitmann01` account through the identity pinned in this repository's local git config; never override that identity, never add `Co-Authored-By` or generated-by trailers. Use conventional commits (`type(scope): imperative subject`). Never commit to `main`: work on a branch named after the ticket, `ticket/<n>-<slug>` (the sibling's convention, for example `ticket/120-csv-worker`), and push it with `-u` (the sibling's git-workflow rule: "Push with `-u` flag if new branch"). Commit or push only when the ticket or the owner says so. Pull requests are merged by fast-forward, as `docs/agents/ticket-workflow.md` describes, so the committer stays the owner identity.
