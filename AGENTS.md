# AGENTS.md

Port Atlas is a software-agnostic, local-first framework for moving software from one language or platform to another intact: a four-tier knowledge graph of a settings-chosen source and target pair, a visual map the owner selects porting work from, criteria/advisor/queue gates, one-to-one translation by coding agents into the target only, and proof (behaviour checks on the new code plus per-tier ontology conformance plus owner confirmation) before anything is done. The pair in this repository's tracked example config is a proving case only, never the product. Read `docs/vision.md` first: it is the single authority on what the product is; this file only adds working rules.

## Stack

TypeScript run natively on Node 22.12 or newer (no build step for Node-side code, erasable syntax only, relative imports carry the `.ts` extension). Hono API server bound to 127.0.0.1 with a per-launch token exchanged for an HttpOnly cookie. React 19 console built with Vite and Tailwind 4, design tokens only. SQLite through better-sqlite3 with hand-written migrations. zod at every boundary. Vitest and Testing Library, Playwright for end-to-end. Biome. pnpm.

## Dev rules

The rule set vendored by the sibling at `../nexuus-bot/docs/agents/rules/` applies: `coding-style.md`, `react-frontend.md`, `nodejs.md`, `security.md`, `release.md`, `testing.md`, `git-workflow.md`, `patterns.md`, `performance.md`, `agents.md`. Where a rule conflicts with this file or the ticket, the ticket wins; flag the conflict in the pull request.

This repository adds:

- Biome stays clean: single quotes, no semicolons, 2-space indent, line width 100, trailing commas.
- No scratch files in the tree; temporary files go to the gitignored `.cache/`.
- Never write inside the configured source repository (in this workspace's proving example, `../agent-desk`); read it only, from pinned exports. Target writes happen only through a ticketed porting execution (a target worktree, branch, or clone sanctioned by the ticket), never by editing a sibling checkout in place for tests.
- Proposal, criteria-draft, advisor, mining, and mapping swarm runs never execute inside either repository: the working directory of those runs is the run folder. Porting runs execute only inside the new target project.
- Every screen uses tokens only and covers its states: first-run, skeleton, no-results, error, stale.
- No em dashes in prose, comments, commit messages or docs.

## Agent skills

### Issue tracker

GitHub issues in this repository. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage labels. See `docs/agents/triage-labels.md`.

### Domain docs

Read in this order: `docs/vision.md` (what the product is), `CONTEXT.md` (plain-word domain definitions), `docs/decisions.md` (decision log; superseded rows are history), then the spec and tickets in this repository's tracker (spec #62 is the current realignment; spec #1 is superseded where it conflicts). Entry points that disagree with the vision are stale: flag them in the pull request instead of following them.

### Design standards

`docs/design-language.md` is the design master; `console/src/index.css` holds its tokens. There is no prototype HTML in the tree: the running console under `pnpm render:check` is the visual reference. For any HTML design or prototype work, load the `design` skill first.

## Dependencies

- **License rule (enterprise requirement):** new dependencies must be MIT licensed; check each licence and obtain owner approval for non-MIT dependencies, with dual-licensed packages counting if MIT is an option. Record approved exceptions in `licensing-exceptions.json`; GPL, LGPL, AGPL, SSPL and Commons Clause are prohibited, and MPL-style copyleft is forbidden except where explicitly approved as build-only.
- **Do not reinvent the wheel:** when a maintained open-source component (or a whole app, or a piece of one) on GitHub solves the need, adopt it instead of writing it by hand - as long as it does not bloat the application. Prefer a small, focused component over a large framework; if adopting something large, justify the size in the PR.
- Approved exceptions live in `licensing-exceptions.json`; the gate is `pnpm check:licenses`.

## Commits

Every commit is authored and committed by the `kanitmann01` account through the identity pinned in this repository's local git config; never override that identity, never add `Co-Authored-By` or generated-by trailers. Use conventional commits (`type(scope): imperative subject`). Never commit to `main`: work on a branch named after the ticket, `ticket/<n>-<slug>` (the sibling's convention, for example `ticket/120-csv-worker`), and push it with `-u` (the sibling's git-workflow rule: "Push with `-u` flag if new branch"). Commit or push only when the ticket or the owner says so. Pull requests are merged by fast-forward, as `docs/agents/ticket-workflow.md` describes, so the committer stays the owner identity.
