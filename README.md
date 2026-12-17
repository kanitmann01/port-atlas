# Port Atlas

Port Atlas is a local-first framework for one job: moving behaviour from an old project to a new one without quietly changing it. That job is a faithful transfer. The new system must do today what people can see, do, and rely on in the old system today. A deliberate difference is allowed only as a recorded exception that the owner approves.

The full product definition, including the executive proof surface (visual map selection, board, charts, proof detail), is [`docs/vision.md`](docs/vision.md). That document is the authority; this README is the quick start.

The pair of projects is a settings choice, not a built-in constant. `atlas.config.json` in a workspace names exactly one source repository and one target repository (paths, names, roles, GitHub owner and repo), a substrate adapter, and a preferred runner. Node ids and counts key by the names recorded there. The tracked `atlas.config.json` in this repository names the current proving case only: source `agent-desk` porting to target `nexuus-bot`. The framework is exercised against that pair and against a renamed pair in tests; neither pair is the product.

What the tool does, in order:

1. Pins both repositories at chosen commits and extracts a knowledge graph from the pinned exports (substrate extraction plus registry and document extractors, then a deterministic tier pass).
2. Maps the graph in four tiers: Tier 0 capability, Tier 1 component, Tier 2 code connections, Tier 3 data points. The owner selects work at Tier 0.
3. Tracks port items with acceptance criteria (current behaviour beside expected behaviour), advisor notes that must become named checks or be waived, and a proof record. Done derives from that proof record plus owner confirmation, never from a note, a link, or ticket state alone.
4. Prepares job sheets and a dependency-ordered queue with a limited number of simultaneous assignments, and serves a local console (board, items, port map, flows, checklist, runs, proof detail) on 127.0.0.1.
5. Publishes a Markdown checklist into the target project and pulls ticked boxes back, and exposes the same checklist over MCP to coding agents.

The source project is pinned and read-only. It is never edited, never tested by running it, and never revisited after an item is ported. Writes happen only in the new target project through a ticketed porting execution; proposal, advisor, mining and mapping runs execute in run folders inside the workspace cache, never inside either repository.

## Requirements

- Node.js 22.12 or newer, git on PATH (init reads each repository's origin remote with git).
- pnpm (the package manager pinned in `package.json`) to install and run this checkout.
- A substrate tool on PATH for `atlas build`: `graphify` (default) or `graphify-ts`. Pick with `--substrate` at init or in settings. Install the Python tool with `uv tool install graphifyy` (or `pipx install graphifyy`) so an executable named `graphify` lands on PATH, or install the MIT TypeScript alternative with `npm install -g graphify-ts` and choose it with `--substrate graphify-ts`. `atlas build` refuses with install instructions when the chosen tool is missing, and the console build action surfaces the same guidance; nothing is built until one of the two is on PATH.
- The `gh` CLI, authenticated, for `atlas sync` (it reads the target repository's issues and pull requests).
- A coding-agent CLI for `atlas run`. Adapters exist for OpenCode, Hermes, pi, Codex, and Claude Code, detected in that order; when none is installed the error names every executable looked for. Only OpenCode, Claude Code and Codex can run a porting execution (`atlas run port`), because only they can be confined to the porting worktree (OpenCode in standalone mode with validated deny rules and the shell off, ticket #166); hermes and pi refuse porting by name, so the init default preference (hermes) cannot port: pass `--runner opencode`, `--runner claude` or `--runner codex`. The console queue form says this before you assign.

## Quick start (fresh workspace)

This sequence was verified end to end on 2026-12-13 in a throwaway workspace holding two small throwaway git repositories. One honest caveat: that verification ran with a stub substrate tool on PATH standing in for `graphify` (the same stub contract the automated tests use), because no real substrate tool was installed on that machine. Install a real one first (see Requirements): the commands, pins, exports and graph loading are the real path, but extraction on your machine uses the tool you install. The automated version runs at the command-line seam in `src/cli/docs.test.ts` on every check, so the commands below cannot silently stop existing.

Clone and install Port Atlas, then point a short alias at its entry point. The workspace is whichever directory `atlas` runs in, so the alias works from any folder:

```bash
git clone https://github.com/kanitmann01/port-atlas.git
cd port-atlas
pnpm install --frozen-lockfile
pnpm build
alias atlas='node /path/to/port-atlas/src/cli/main.ts'
```

Create a fresh workspace directory beside (or anywhere apart from) the two repositories, then initialise it. `--owner` is needed only when a repository has no GitHub origin remote for init to read:

```bash
mkdir my-port-workspace
cd my-port-workspace
atlas init --source ../old-project --target ../new-project --owner <github-owner>
```

Init writes the tracked config `atlas.config.json`, the tracked registry folder `registry/`, and the ignored cache folder `.atlas/`. Repository names default to their folder names; pass `--source-name` and `--target-name` to record different names. Running init again keeps the existing configuration.

Build the graph. Build pins both repositories at HEAD by default, exports the pinned trees into the cache, extracts them, and loads one graph database:

```bash
atlas build
atlas status
```

Status prints the workspace, the build id, each repository's pinned commit beside its live head (so staleness is visible), node and edge counts, the last sync, item lines, queue lines, and checklist progress when those records exist. Add `--json` to any command for machine-readable output.

Serve the console. Build it in the Port Atlas checkout first (`pnpm build` there, as in the clone sequence above) and rebuild after every update that touches `console/src/`, `console/public/`, `console/index.html` or `console/vite.config.ts`, or that changes `package.json`, `pnpm-lock.yaml` or any root `tsconfig*.json`; serve refuses with a coded error while the built console is missing or its build stamp no longer matches that same set of inputs in the tree or the built assets beside it (so inputs or assets changed after a build are refused instead of silently shown; the stamp is tamper-evidence written only by `pnpm build`, see the reference). Serve binds 127.0.0.1 only, on an ephemeral port unless `--port` says otherwise, and prints a URL carrying a one-time token:

```bash
atlas serve
```

Open the printed URL promptly: the token in its fragment is exchanged once for an HttpOnly session cookie and is dead afterwards. Press Ctrl+C to stop.

Preview the target issues a queue batch would create (creation itself stays deferred until the owner decision after the live trial on #76, so this prints the dry run and creates nothing):

```bash
atlas issues preview
```

Then read the reference below for the remaining commands (`sync`, `run`, the checklist round trip, and `mcp`) and for how criteria, the queue, the board, and Done derivation work.

From there, the unaided journey in the console is: discover business capabilities on the Port map (or run `atlas discover` for the hybrid structural plus AI-grouped record), select one discovered capability or a file, run mining and accept what is right in Review, browse the discovered features on the Features screen, select what moves (a file on the Port Map, a capability in its Discovered capabilities panel, or a whole feature on Features), draft and approve criteria on the proof detail, assign it in the queue (the form names the porting runners), then port, prove and promote from the command line (`atlas run port --item <id> --runner opencode` (or claude or codex), `atlas run prove --item <id>`, `atlas run promote --item <id>`), and confirm done on the proof detail once its checks pass.

One step needs declaring before prove can run: the authoritative implementation validation contract. `atlas run prove` requires `porting.authoritativeImplementation` in the workspace `atlas.config.json` and refuses coded (`ATLAS_PROVING_VALIDATION_CONFIG_MISSING`) with a migration fix when it is absent; existing workspaces without it stay readable for status and UI, but new proof needs it. The contract declares the target's authoritative source patterns, ordered validation command argv arrays (never shell strings), generated artifact mappings with their reproduce command, runtime twin candidate patterns or generated artifact fallbacks (at least one is required), optional required public API compatibility declarations, and the test command argv (for `node --test` include the tap reporter part `--test-reporter=tap` so the executed and skipped counts parse). Prove scans ignored, test and `node_modules` directories for undeclared same-stem runtime duplicates, refuses escaping symlinks and internal directory links, rehashes every worktree file without metadata caching before and after validation and tests, and binds the post-validation revision, config digest, logs and artifact hashes into the proof. The fields are documented in the reference:

```json
{
  "schemaVersion": 1,
  "repositories": [
    { "path": "../old-project", "github": { "owner": "acme", "name": "old-project" }, "role": "source", "name": "old-project" },
    { "path": "../new-project", "github": { "owner": "acme", "name": "new-project" }, "role": "target", "name": "new-project" }
  ],
  "adapters": { "substrate": "graphify" },
  "runner": "hermes",
  "porting": {
    "authoritativeImplementation": {
      "sources": { "include": ["src/**/*.ts"], "exclude": ["src/**/*.test.ts"] },
      "validationCommands": [
        { "id": "typecheck", "argv": ["node", "scripts/typecheck.mjs"], "timeoutMs": 60000 }
      ],
      "generatedArtifacts": [
        {
          "id": "runtime",
          "sources": ["src/**/*.ts"],
          "artifacts": ["dist/**/*.js"],
          "reproduce": ["node", "scripts/build-runtime.mjs"],
          "timeoutMs": 120000
        }
      ],
      "runtimeTwins": { "patterns": ["**/*.js"], "allow": ["docs/**"] },
      "compatibility": {
        "requiredPublicApi": [
          { "name": "legacyGreet", "reason": "documented compatibility API" }
        ]
      },
      "tests": { "command": ["node", "--test", "--test-reporter=tap"], "timeoutMs": 120000 }
    }
  }
}
```

## Documentation

- [Command and concept reference](docs/reference.md): every `atlas` command with arguments, output, and exit codes, plus faithful transfer, the tiers, the criteria gate, job sheets and the queue, Done derivation, MCP setup, the security model, adapter extension points, and the deferred decisions.
- [CONTEXT.md](CONTEXT.md): the plain-word vocabulary (faithful transfer, exception, job sheet, tiers, Done).
- [docs/decisions.md](docs/decisions.md): the decision log (D1 onward), including the 2026-12-13 realignment rows D12 to D34 that this documentation follows.
- [docs/design-language.md](docs/design-language.md): the console design master; `console/src/index.css` holds its tokens.
- [AGENTS.md](AGENTS.md): stack, dev rules, licence rule, and commit conventions for working in this repository.

## Development

```bash
pnpm install --frozen-lockfile
pnpm check            # type check, Biome, tests with coverage thresholds
pnpm check:licenses   # dependency licence gate (MIT required, see AGENTS.md)
pnpm build            # build the console into console/dist
pnpm atlas --help     # from this checkout; prints every command and option
```

Work happens on a `ticket/<n>-<slug>` branch in a git worktree under `.cache/worktrees/`, never on `main`. See `docs/agents/ticket-workflow.md`.
