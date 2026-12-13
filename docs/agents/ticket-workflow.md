# Working a ticket

Every implementation ticket is a GitHub issue: a sub-issue of the spec, labelled `ready-for-agent`, with native blocked-by links. Work only a ticket whose blockers are closed.

## Start

1. Read `AGENTS.md`, then the spec (`gh issue view 1 -R kanitmann01/port-atlas --comments`), then the ticket (`gh issue view <n> -R kanitmann01/port-atlas --comments`).
2. For console work, read `docs/design-language.md`, then run the render check (`pnpm render:check`) on the real console at 900x600, 1280x800 and 1600x1000: the console under the render check is the prototype (decision D27). The HTML prototype at `prototypes/port-atlas-interactive-prototype.html` is superseded and historical; do not use it as current reference. Load the `design` skill before designing or restyling a screen.
3. Work in your own worktree, never in another ticket's: `git worktree add .cache/worktrees/<n> -b ticket/<n>-<slug> origin/main`, then `pnpm install --frozen-lockfile` inside it.

## Build

- The ticket's acceptance criteria are the definition of done. Do not widen or shrink the ticket. If a criterion is impossible as written, do the closest thing that keeps the others true and say so in the pull request.
- Test at the seams the spec's Testing Decisions name: the `atlas` command as a real process, with stub executables for external tools and throwaway repositories; the HTTP handler, the MCP server and the Runner interface in process; screens under Testing Library with `fetch` wired to the real in-process handler; rule tables at the function level. Never mock an internal module.
- The two sibling repositories are read-only. A test never touches them, and a swarm run never executes inside them.
- Node-side TypeScript is erasable only (no enums, no parameter properties, no namespaces) and relative imports carry the `.ts` extension. Biome style throughout.
- No new dependency without the owner's approval under the licence rule in `AGENTS.md`.

## Finish

- `pnpm check`, `pnpm check:licenses` and `pnpm build` all exit 0.
- Commit in small conventional commits on the ticket branch. No trailers. Never commit to `main`.
- Push and open a pull request whose body states what it delivers, the test evidence, decisions taken where the ticket was silent, and anything not done. Its last line is `Closes #<n>`.
- Report honestly: what was built, what was not, what could not be verified.

## Review and merge

- A reviewer checks the pull request against the ticket's criteria, the spec and the design rules. Fix every blocking finding before merge.
- Merge by fast-forward, so author and committer stay the owner identity: rebase the branch onto `origin/main`, push the rebased branch, wait for CI, then fast-forward main (`git push origin <branch>:main`). Never squash or rebase through GitHub: that makes GitHub the committer.
- Confirm the ticket's issue is closed; if it is not, close it with a comment linking the pull request. Remove the worktree and the remote branch.
