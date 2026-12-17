# Port Atlas reference

This reference covers every `atlas` command with its arguments, output, and exit codes, and the concepts the commands implement. Every command and flag below is grounded in `atlas --help` (the usage text in `src/cli/usage.ts`) and in the command code under `src/cli/commands/`. A test at `src/cli/docs.test.ts` parses this file and fails when a documented command or flag does not exist in the usage text, and when a usage command or flag is missing here. The same test file runs the quick start end to end against a throwaway workspace.

## How to read the command line

The workspace is the directory `atlas` runs in. `init` writes the tracked config `atlas.config.json` and registry folder `registry/`, plus the ignored cache folder `.atlas/` (decision D2). Commands after init read that config; repository names recorded at init are the ones node ids and counts key by (D18).

Exit codes are the same for every command:

| Exit | Meaning |
|---|---|
| 0 | Success. For the checklist commands in check mode, success also means no drift. |
| 1 | Failure. The command ran and could not finish, or (checklist check mode) drift was found. Errors print a coded anatomy: code, message, why, fix, and what was preserved. |
| 2 | Usage. The command line named an unknown command, an unknown flag, a flag given twice, a missing flag value, or an unexpected argument. Nothing was changed. |

Two global options work on every command. `--json` prints the result as JSON instead of text (errors become JSON on stderr). `--help` (or `-h`) prints the full usage text and exits 0, whatever command it sits beside; running with no command prints the usage text to stderr and exits 2.

Flag values accept both `--name value` and `--name=value` forms. A repeated flag is refused except where a command says it is repeatable (`build` imports). Every error carries a machine-readable code such as `ATLAS_USAGE`; the full code table lives in `src/core/errors.ts`.

## Command index

| Command | One line |
|---|---|
| `atlas init` | Create the workspace: registry, cache, repositories and adapters |
| `atlas build` | Pin, export and extract both repositories, then load the graph |
| `atlas status` | Show pins, live heads, counts, staleness and the last sync |
| `atlas issues` | Preview target issues from the queue, and preview linking an item into a ticket (creation deferred) |
| `atlas sync` | Read the target repository's issues and pull requests through `gh` |
| `atlas serve` | Start the local console on 127.0.0.1 and print its URL |
| `atlas run ontology` | Plan and run ontology slices over the graph with a runner CLI |
| `atlas mcp` | Serve the checklist MCP tools over stdio for coding agents |
| `atlas publish-checklist` | Write the Markdown checklist to its configured path in the target |
| `atlas pull-checklist` | Import ticked boxes from the published checklist |

## atlas init

Creates the workspace in the current directory when no config exists, and keeps the existing configuration when one does. It reads each repository's GitHub origin remote with git to learn owner and repo name; `--owner` covers a repository with no origin remote.

Arguments:

- `--source <path>`: source repository path (required when creating a workspace).
- `--target <path>`: target repository path (required when creating a workspace).
- `--source-name <name>`: source repository name (default: its folder name).
- `--target-name <name>`: target repository name (default: its folder name).
- `--owner <owner>`: GitHub owner when a repository has no origin remote.
- `--substrate <name>`: substrate adapter, `graphify` (default) or `graphify-ts`. The chosen tool must be installed before the first build: `graphify` installs with `uv tool install graphifyy` (or `pipx install graphifyy`), `graphify-ts` with `npm install -g graphify-ts`. A build without it refuses coded (`ATLAS_SUBSTRATE_MISSING`) naming the install command, and the console build action surfaces the same guidance.
- `--runner <name>`: preferred swarm runner recorded in settings (default `hermes`). The default is a read-only swarm preference only: hermes cannot run a porting execution, so porting always needs `--runner opencode`, `--runner claude` or `--runner codex` (see `atlas run port`).

The two repositories must exist, be git repositories, resolve to different paths, and record different names. Exactly one source and one target are required by the settings schema. Writes are the config file, `registry/` (with a `.gitkeep` while empty), and `.atlas/` with its self-ignore file. Both repositories are only read.

Output (text): the workspace path, the config file name (noted as kept when a config already existed), the registry and cache folder names, one line per repository (role, name, path as recorded, GitHub owner/repo), then the substrate and runner. Output (JSON): `workspace`, `config`, `registry`, `cache`, `created` (false when an existing config was kept), `repositories`, `adapters`, and `runner`.

Exit codes: 0 on success. 1 when the configuration cannot be created or kept (missing repository paths, a repository that does not exist or is not git, an owner determinable from neither origin nor the owner option, git not installed, or a settings schema violation). 2 on usage errors, including an unknown substrate name.

## atlas build

Pins both repositories (HEAD unless a commit option says otherwise), exports each pinned tree into the cache, runs the substrate tool and the registered registry and document extractors over the exports, adds the deterministic tier pass, merges any imported graphs beside the extraction, and loads the result as the current graph build. Rebuilding the same pins replaces the earlier build and says so. The live repositories are never written by a build.

Arguments:

- `--source-commit <rev>`: pin the source repository at this commit (default HEAD).
- `--target-commit <rev>`: pin the target repository at this commit (default HEAD).
- `--import <repository>=<path>`: import an existing graph file for a repository, beside the pinned extraction. Repeatable, one value per import.
- `--import-commit <repository>=<commit>`: the commit the import was made at, required with every import. The path resolves against the workspace root and the commit must exist in that repository.

Output (text): the build id (short), substrate name and version, one pinned line per repository, any import lines, total node and edge counts with per-repository counts, one line per extractor run with its summary counts, a replaced-builds line when earlier builds of the same pins were replaced, and the duration. Warnings (for example a decisions document missing from an export, or an extractor edge dropped because its endpoint is not in the combined graph) go to stderr and never fail the build; a thrown extractor error does. Output (JSON): `buildId`, `builtAt`, `substrate`, `substrateVersion`, `repositories`, `nodes`, `edges`, `byRepo`, `replacedBuilds`, `extractors`, import fields, `warnings`, and `durationMs`.

Exit codes: 0 on success, warnings included. 1 when the workspace is missing, a pin or import commit does not exist, the substrate tool is missing or fails, an extractor throws, or the graph cannot be loaded; a failed build leaves any previous build untouched. 2 on usage errors (for example an import without its commit).

## atlas status

Shows the workspace picture in one read. It writes nothing.

Arguments:

- `--item <id>`: show the facts of one port item instead of the workspace summary, including its proof record inputs (behaviour checks, per-tier conformance, exceptions, leanness, and owner confirmation state), its proof digest, criteria revision, queue holder, who, parent, decision references, and any stored legacy override (shown as display data only, deriving nothing).

Output (text), in order: the workspace path; the current build line or `none (run atlas build)`; one line per repository with role, name, pinned commit, live head, node and edge counts, and `fresh` or `stale` (stale means the live head has moved past the pin), followed by per-extractor counts; the shared group counts; the graph totals line; the sync line (never synced, or age, timestamp, watermark, ticket counts, and linked count); one line per port item with its derived lifecycle status, an `excepted` note and a criteria-gate note when they apply, and the derivation reason; an items totals line (total, done, excepted, not done) when items exist; counts lines by lifecycle status, board column, queue state, area, and per-tier conformance (no parity counts are printed); one line per queue entry with its state, holder, job sheet revision, and readiness with named blockers; a checklist progress line when entries exist; and a queue totals line when entries exist.

Two labelling rules matter here (D29). The per-item status is the engine-derived lifecycle status, computed with no synced ticket facts, so a referenced ticket counts as open until a sync supplies facts; the line names the criteria gate separately. The headline done count follows proof-verified done (the board derivation), so a stored legacy override is listed for the item but derives no status, no board column, and no done count.

Output (JSON): the graph report (workspace, build, staleness, totals, repositories, shared counts) plus `sync`, `items` (id, title, status, reason, done, excepted, criteriaGatePassed), `itemCounts`, `counts` (by lifecycle status, board column, queue state, area, and per-tier conformance), `queue`, and `checklist` progress. With the single-item option, the output is that item's facts plus the same counts.

Exit codes: 0 on success, including before any build (the build line says none). 1 when the workspace config is missing or invalid, or the named item does not exist. 2 on usage errors.

## atlas item

The work-queue writes for one port item (`skip`, `who`, `edit`, `confirm-done`) and, with `select`, the derivation of a migration unit from an owner selection. Every write appends a timestamped entry to the append-only event log, except derivation (`select`) and Tier 0 seeding, which write their items directly and append no event. There is no status-override action: a stored legacy override is display data only.

Actions:

- `atlas item select`: derive the executable migration unit for one source file from a selection (ticket #146), the mechanism behind selection becoming a tracked port item. Options: `--node <node id>` (repeatable) and `--feature <id>` (repeatable, a discovered feature id such as `DF-001`); at least one is required. The selected nodes resolve to their source files (rollup kinds such as Capability are never owned): one file derives a unit item keyed `file:<source repo>:<path>` owning every source node in that file, hung under the seeded capability item for its ancestor when one exists, whatever that parent's lock state. A selection spanning several files writes nothing and lists the per-file candidates to narrow by. Unknown ids, an overlap with a non-skipped item, and an overlap with a locked item (proof, criteria, links, tickets or a queue entry) are refused writing nothing; an exact unit-key match on a non-skipped item returns the existing item, and a skipped item carrying the key is replaced by a fresh unit with the same key. The HTTP twin is `POST /api/items/select` with `{ nodeIds?, featureIds? }`.
- `atlas item skip <item id>`: record a skip. Options: `--decision <ref>` names the decision the skip rests on (required; a skip without it is refused writing nothing) and `--by <actor>` records who acted (default: cli).
- `atlas item who <item id>`: set who works the item. Options: `--who <owner|agent>` and `--by <actor>`. The answer offers the repository label for that who (`ready-for-human` for the owner, `ready-for-agent` for an agent); label apply is not available in this build, so the offer is named and nothing is applied.
- `atlas item edit <item id>`: edit non-gate fields only. Options: `--title <text>`, `--area <area>`, `--who <owner|agent>`, and `--by <actor>`. Proof and criteria are gate fields and are never editable here.
- `atlas item confirm-done <item id>`: the owner confirmation gate. Options: `--by <actor>` and `--proof-digest <hex>` (the current proof digest, as read from the item facts). A stale digest is refused writing nothing; a matching digest confirms done only when every proof blocker and the criteria gate pass.

Output (text): one line naming the item and the recorded outcome (for `select`, the derived item id, its unit key and source node count, or one candidate line per file). Output (JSON): the action and the recorded fields (decision references, who and label offer, edited title and area, the owner confirmation, or for `select` the unit result `{ kind: 'unit', itemId, unitKey, sourceNodeIds }` or the candidates result `{ kind: 'candidates', units: [{ unitKey, file, nodeCount }] }`).

Exit codes: 0 on success. 1 when the item does not exist, a skip has no decision reference, who is invalid, the digest is stale, the proof gates refuse, or a derivation is refused (no build, an unknown selection, or an overlap). 2 on usage errors.

## atlas issues

Previews target issues from the queue in dry-run and stub modes only (ticket #27, realigned 2026-12-13). Real creation in the configured target repository is deferred: it happens only after the owner records the deferred target-ticket decision and the live trial outcome is recorded successful on #76, and only for an item whose criteria gate has passed. Until then no form of this command creates an issue or edits a ticket body, and no code path in this command runs `gh` at all. A created or linked issue, when creation is one day authorised, is navigation provenance only: creating or linking never makes an item planned or Done, because board state derives from the queue, the criteria gate, and the proof record. Actions:

- `atlas issues preview [item ids...]`: dry-run preview of creation. With item ids it previews exactly those items, in the order named; with none it previews every queued item in queue order, and says so in its selection line. Each preview names the configured target repository (from settings, never a built-in pair), the title, the port-atlas marker with the configured item id, the source evidence pointers, the current-versus-expected criteria from the item criteria revision, and the job sheet (source pointers, behaviour to preserve with checks, target conventions, done meaning, approved exceptions, advisor dispositions). It also shows the exact `gh` argv creation would run, labelled would-run, without executing it. An item whose criteria gate has not passed still previews, marked not ready with every gate blocker named; creation would refuse it. An unqueued item previews with a job sheet generated for the preview only; a queued item previews with its stored sheet. A preview creates nothing and writes nothing.
- `atlas issues create [item ids...]`: the same dry-run preview. Without an apply flag it is identical to the preview form and creates nothing.
- `atlas issues link <item id> <ticket number>`: preview of writing the marker into an existing synced ticket. The preview shows the marker, whether the synced body already marks the item (then nothing would run), the criteria gate state, the body after injection, and the exact would-run `gh` argv, labelled would-run and never executed. It reads the sync store only and edits nothing.

Arguments:

- `--apply`: ask to apply a preview. While creation is deferred this is refused with the coded error `ATLAS_ISSUE_CREATION_DEFERRED`, whose message names the deferred owner decision and the #76 live trial outcome condition. Nothing is created or changed.
- `--confirm`: confirm a preview. Refused with the same coded error as the apply flag while creation is deferred.

Output (text): the mode line (preview, creates nothing), the configured repository, the selection rule, then per item the title, marker, readiness with named gate and dependency blockers, criteria revision and any approved revision, source evidence, current-versus-expected criteria, the job sheet sections, and the would-run `gh` argv, followed by the would-be issue body. For link, the ticket, marker, already-marked state, gate blockers, would-run argv, and the body after injection. Output (JSON): the preview object (`mode`, `action`, `repository`, `selection` or ticket fields, per-item previews with `ready`, `gateBlockers`, `blockers`, criteria, `jobSheet`, `body`, and `wouldRunGhArgv`, plus a created or linked count that is always zero in this build).

Exit codes: 0 on a preview, including a not-ready preview (the blockers are data in the preview, not a failure). 1 when the item or ticket does not exist, or on the coded deferred refusal for an apply or confirm flag. 2 on usage errors (unknown action, a link without exactly an item id and ticket number, an unknown flag).

## atlas sync

Reads the target repository's issues and pull requests through the `gh` CLI and caches them in the workspace, recording a watermark so later syncs can ask conditionally. The target repository is only read through `gh`; sync writes only inside the workspace cache and registry.

Arguments:

- `--full`: ignore the watermark and read every issue and pull request again. A full sync also reports cached tickets that no longer exist on GitHub as removed.

Output (text): the repository (owner/name, noted when full), the request count, fetched record count (noting a 304 short-circuit or a refused ETag when they happen), ticket counts open/closed/merged, removed count on a full sync, how many tickets link to a port item, the watermark, and the duration. Warnings go to stderr. Output (JSON): the same summary as an object.

Exit codes: 0 on success. 1 when `gh` is missing, unauthenticated, or returns data the tracker cannot read. 2 on usage errors.

## atlas serve

Starts the local console server and prints its URL, then runs until stopped. The console must have been built in the Port Atlas checkout first (`pnpm build`); serve refuses with a coded error while the built console is missing. The build stamps the output folder with a hash of every input that can change the built console (`console/src/`, `console/public/` when present, `console/index.html`, `console/vite.config.ts`, `package.json`, `pnpm-lock.yaml` and every root `tsconfig*.json`) and with a hash of the built assets themselves, and serve recomputes both hashes and refuses coded (`CONSOLE_ASSETS_STALE`, fix text naming `pnpm build`) when the stamp is missing or either hash no longer matches the files a genuine build stamped, so sources or assets changed after a build are refused instead of silently served. The two hashes are tamper-evidence, not a signature: they give accident-resistance (leftover or edited assets beside a genuine stamp refuse), not adversarial resistance, since a local writer can hand-write a stamp from the read helpers alone, the same property the source hash always had. The post-#169 walkthrough failure (a stamp refreshed beside old assets without rebuilding) is prevented by caller isolation instead: the only stamp writer in the tree is the Vite build hook in `console/vite.config.ts`, so no server or test code path stamps without building. A packaged install that ships only the built folder (no console sources beside it, even when a `package.json` ships beside the bundle) is accepted as shipped.

Arguments:

- `--port <n>`: bind this port instead of an ephemeral one (0 to 65535; 0 also means ephemeral).

Output (text): one `console` line with the URL, which carries the per-launch one-time token in its fragment, then a prompt line. Output (JSON): `url`, `host` (always `127.0.0.1`), and the bound `port`. The server binds 127.0.0.1 only. Stopping with Ctrl+C or SIGTERM closes the server and exits 0.

Open the printed URL promptly. The console page exchanges the token once at the session endpoint for an HttpOnly cookie; the token is dead after its first exchange, right or wrong attempts aside (see the security model section).

Exit codes: 0 when stopped cleanly. 1 when the built console is missing or stale or the port is already in use (the error names the port and the fix). 2 on usage errors, including a port that is not a whole number in range.

## atlas run ontology

Runs one swarm task over the current graph build. The task is the single positional argument. The `ontology`, `mining`, `mapping` and `advisor` tasks are implemented in this build; the name `all` is recognised but refuses with the coded error `ATLAS_TASK_UNSUPPORTED`, because it is not built yet. Documenting it as recognised-but-refusing is the current truth; do not plan a run around it. The `mapping` task plans one slice per port item over both pinned exports; with `--item <id>` it plans only that item's slice through the same planning path (same digest, cache and Review accept flow as the slice the whole-graph run plans for it), and an unknown id is a usage error naming it. A mapping slice whose item has no persisted link and no derived target candidate (counterpart, `ports_to`, Tier 2 pairing, or the normalized-path pairing described under linking) carries a named `targetEvidenceUnavailable` reason ("no target nodes for this item in the current build") in its bundle and preflight instead of a silent empty target side: the runner records its tiers missing against that absence and the builder drops those claims with the reason named, never recording them as tier missing. The `advisor` task plans exactly one pre-port slice scoped to one port item: it requires `--item <id>`, reads only the files of that item's one source module from the pinned source export, and writes its proposal under the advisor proposal folder for Review. The item's files must resolve to a single module area and at least one readable file, or the run is refused as a usage error naming the item. The preflight names the item, its module and its criteria revision (0 when the item carries no criteria yet, since the pre-port pass works on a draft criteria revision and on none); accepting the proposal in Review attaches its notes to the item criteria automatically when criteria already exist (ticket #162), and approves nothing: disposition (convert or waive) still happens from the proof detail, whose manual attach form is only a fallback for a note Review did not carry. When no criteria exist yet, or the item is locked, the accept notice names why nothing attached.

Arguments:

- `--runner <name>`: runner to use, wins over the workspace preference and detection. Adapters exist for OpenCode, Hermes, pi, Codex, and Claude Code, detected in that order when no preference or override applies. An unknown runner name is a coded error even before a real run starts, and when no runner is installed the error names every executable that was looked for.
- `--model <name>`: model passed to the runner, when one is named. The runner name, the model (or the runner default, unnamed), and the outcome land on the run's job record, which the Runs screen shows.
- `--concurrency <n>`: how many runner CLIs run at once (default 2, at most 8).
- `--only <slice>`: plan and run one slice, matched by its key, its tail form (for example `Screen/main`), or an alias. No match is a usage error naming the three forms. Refused for the `advisor` task and for a mapping run with `--item`, where `--item` already selects its one slice.
- `--item <id>`: the port item an `advisor` or `mapping` run is scoped to, the assigned item a `port` run consumes, or the assigned item a `prove` run tests. Required for `advisor`, `port` and `prove` (a missing id is a usage error), optional for `mapping` (one item's slice instead of the whole graph), and refused on the other tasks.
- `--agent <id>`: assignment holder a `port` or `prove` run acts as (port and prove only). Defaults to the queue assignment holder; a named agent that is not the holder is refused writing nothing.
- `--test-command <part>`: one argv part of the test command a `prove` run executes directly in the porting worktree, with no shell and no shell string splitting (prove only, repeatable: repeat the flag once per argv part). A part that starts with dashes needs the equals form, for example the equals form with the part written immediately after the equals sign; the space form before a dash-led part is a usage error, as is an empty part. Defaults to `porting.authoritativeImplementation.tests.command`, then legacy `porting.testCommand`, in `atlas.config.json` when no flag is given.
- `--check-kind <kind>`: behaviour check kind a `prove` run records, one of `unit`, `integration` or `manual-scenario` (prove only). Defaults to `porting.checkKind` in the config, else `unit`.
- `--timeout <ms>`: runner timeout in milliseconds for a `port` run, test timeout for a `prove` run (port and prove only, a positive whole number).
- `--yes`: start without asking for confirmation.
- `--dry-run`: print the preflight and stop. A dry run only reads: no migration, no run folder, no event log. For `port`, print the worktree plan and write nothing (no worktree, no assignment change, no events). For `prove`, print the proving plan (item, holder, worktree, command, validation commands and config digest, generated artifact mapping count, criteria count) and write nothing (no proof, no test run, no events, no job).

### atlas run port

Native porting execution (ticket #149, hardened by review): `atlas run port --item <id>` consumes the assigned job sheet of one queued item under a per-item launch lock (a second concurrent launch is refused with `ATLAS_PORTING_ALREADY_RUNNING`), creates an isolated git worktree of the assigned target at `.atlas/port-worktrees/<item>-<run-id>` on branch `port/<item>-<run-id>` from the target HEAD, and invokes one runner adapter there in worktree mode with the job sheet bundle. Source and target must be disjoint roots (either containment direction is refused, as is a cache or worktree path inside the source), and the target must be the git worktree root itself, never a subdirectory. A dirty target checkout does not block the run (the base commit is recorded and named). Source material is pinned and complete: the files the job sheet cites are resolved through the current build to the pinned export at the pinned source commit, contained inside that export, and travel in the bundle as contents (repo-relative paths, never a live source checkout path), refusing coded when a pointer is unresolved, the pinned export is missing, or the total content exceeds 256 KB. The bundle and its transcript are recorded in the run folder; a file-transported bundle lands as the unique transport artifact `port-bundle-<run-id>.json`, which Atlas removes after the run and which the agent must never stage or commit (committing it fails the run coded). The live source HEAD and status are captured before and after the runner: any change fails the run with `ATLAS_PORTING_SOURCE_MODIFIED`, is recorded as a delta, and is never repaired by Atlas. Supported porting adapters are claude, codex and opencode, all edit-only (`src/core/porting/run-port.ts` capability table): Claude Code runs in its acceptEdits permission mode (edits auto-approved, general shell is not), Codex runs in its workspace-write sandbox (which keeps `.git` read-only, so it cannot commit), and OpenCode runs in standalone mode against a private server whose `OPENCODE_CONFIG_CONTENT` env carries the validated v2 deny rules (`external_directory` deny for every outside path, `shell` deny outright, and `edit` deny for `../**`; ticket #166, live-proven on v2.5.1 in a linked-worktree topology: the #149 escapes were delivery and topology failures, plain `run` attaching to a shared service started without that env and `external_directory` being scoped to the git project rather than the cwd, not a shape failure). None is told to run shell, git, or tests, and none commits: each leaves an uncommitted diff that Atlas captures, and the service, not the agent, runs tests (prove) and commits (promote). The shell tool is fully off for OpenCode in worktree mode (there is no path-based shell confinement; shell resources are raw command text), so the agent writes only through the write and edit tools inside the worktree. Tracked-symlink preflight (ticket #175): before anything is created, tracked symlinks at the base commit (mode 120000, target text read from the blob so no filesystem symlink support is needed) are resolved against the planned worktree, following chains between tracked links, and any link resolving outside refuses the run with `ATLAS_PORTING_SYMLINK_ESCAPE`, naming each path and its resolved target; internal and dangling-inside links are allowed. Coverage is tracked links only: untracked pre-existing links and untracked Windows junctions are not scanned, and with the shell off the agent cannot create new links mid-run. For OpenCode worktree spawns (ticket #175) the parent `OPENCODE_CONFIG` and `OPENCODE_CONFIG_DIR` variables are stripped, so a user-global config cannot widen permissions past the validated payload; the adapter-set `OPENCODE_CONFIG_CONTENT` is unaffected, and read-only runs keep both variables. Claude and codex are stub-verified only on this machine (their CLIs are not installed here); their live confinement smoke is a recorded pre-second-migration gate, so no live confinement is claimed for them. Hermes and pi are refused by name with `ATLAS_RUNNER_MODE_UNSUPPORTED` before anything is spawned or created: they document no confinement to the worktree (pi remains a read-only review runner). Events `porting.started` and `porting.finished` (with failure code and message and the transcript path) and a job record (type `porting`, runner and model named, so the Runs screen shows it) always land, including on failure. Success leaves the assignment assigned to its holder for the separate proof-return step; failure, cancel and timeout release the assignment only while the original holder still holds it (a mid-run reassignment is left alone and recorded as a skipped release) and keep the worktree at its recorded path for inspection. Nothing in a port run marks proof or done. Output (text): the run and item, agent, runner and model, outcome, worktree, branch, base and head commit (or none committed), pinned source commit, changed files, the dirty-target note when it applies, the transcript path, and the assignment outcome. Output (JSON): the structured result, or with the dry-run option the plan object with `dryRun` true. Exit codes: 0 when the outcome is succeeded and on a dry run. 1 when the runner fails, is cancelled or times out, commits the bundle artifact, or modifies the live source (the assignment is released holder-scoped and the worktree kept), and on coded refusals (holder mismatch, launch already running, overlapping roots, target not the worktree root, unresolved or oversized pinned source, escaping tracked symlink, unsupported runner). 2 on usage errors (missing `--item`, a bad `--timeout`, an unknown flag).

### atlas run prove

Machine-generated proof (ticket #150, hardened by review, and extended by the authoritative implementation validation contract in issue #196): `atlas run prove --item <id>` first runs the configured authoritative implementation validation commands and checks implementation authenticity inside the worktree of the latest successful porting outcome for the assigned item, then runs the target project's declared test command in the same worktree, and returns the proof through the same board return an orchestrator-typed return uses (holder and criteria-revision guards and owner-approval stripping unchanged, `src/core/board/store.ts`). The command is an argv array run directly with no shell: repeated `--test-command` flags (one flag per argv part) win over `porting.authoritativeImplementation.tests.command`, then legacy `porting.testCommand`, in `atlas.config.json`; `porting.checkKind` defaults the check kind, else `unit`; a contract `tests.timeoutMs` supplies the test timeout when `--timeout` is absent. A part starting with dashes needs the equals form (the equals form, part written immediately after the equals sign); the space form before a dash-led part and an empty part are usage errors (exit 2). A missing or empty command (no flag and no config), and a named test binary that is not on PATH, refuse coded (`ATLAS_PROVING_NO_TEST_COMMAND`, `ATLAS_PROVING_TEST_BINARY_MISSING`) writing no proof; a spawn failure other than a missing binary refuses coded `ATLAS_PROVING_TEST_UNAVAILABLE`.

Authoritative implementation contract (`porting.authoritativeImplementation` in `atlas.config.json`): an explicit, language-neutral declaration required for every new `prove` run. Existing workspaces without it stay readable for status, reads and UI, but another prove refuses coded `ATLAS_PROVING_VALIDATION_CONFIG_MISSING` with a fix naming the contract to add; the engine never infers a language from file extensions or silently passes proof because the field is absent. Every command field is an argv array validated by zod, never a shell string, so no shell splitting or quoting is implied. The fields are:

- `sources.include` (required, non-empty repository-relative glob patterns) and `sources.exclude` (optional patterns): the target's authoritative implementation files. Patterns use forward slashes and `*`, `**`, `?`, `{a,b}`; absolute paths, backslashes and `..` segments are refused. A selection matching no file in the worktree refuses coded `ATLAS_PROVING_VALIDATION_CONFIG_MISMATCH`.
- `validationCommands` (required, non-empty ordered list): each entry is `{ id?, argv, timeoutMs? }`, where `argv` is a non-empty argv array run directly in the porting worktree under the same confinement and environment as the test run. Ids default to `validation-1`, `validation-2` and must be unique. A non-zero exit refuses coded `ATLAS_PROVING_VALIDATION_FAILED` with the validation log preserved, a timeout refuses `ATLAS_PROVING_VALIDATION_TIMEOUT`, an abort refuses `ATLAS_RUN_CANCELLED`, an output cap or unsafe tool argument refuses `ATLAS_PROVING_VALIDATION_STOPPED`, a missing binary refuses `ATLAS_PROVING_VALIDATION_BINARY_MISSING`, and a spawn failure refuses `ATLAS_PROVING_VALIDATION_UNAVAILABLE`; none records proof. A validation command that mutates the worktree refuses `ATLAS_PROVING_TREE_CHANGED`. Validation logs land at `.atlas/runs/<prove-run-id>/validation-<id>.log`.
- `generatedArtifacts` (optional list): each declaration is `{ id?, sources, artifacts, reproduce }`, mapping authoritative source patterns to generated artifact patterns with a non-empty reproduce argv. Before validation and tests, prove copies the worktree to a throwaway directory, deletes the declared artifact files there, runs `reproduce` there, and requires the regenerated artifact paths and SHA-256 hashes to match the worktree's exactly; the porting worktree is never mutated. A mismatch refuses coded `ATLAS_PROVING_GENERATED_ARTIFACT_STALE`, a declaration whose source or artifact patterns match no file refuses `ATLAS_PROVING_VALIDATION_CONFIG_MISMATCH`, and a failing or missing reproduce command refuses `ATLAS_PROVING_GENERATED_ARTIFACT_INVALID`.
- `tests` (optional object, needed when no legacy command is set): `{ command?, timeoutMs? }`. `command` is the test argv; the effective test command, check kind and timeout are bound into the proof.

The contract shape and an example (argv arrays only; for `node --test` include the tap reporter part `--test-reporter=tap` so the executed and skipped counts parse):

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
          "reproduce": ["node", "scripts/build-runtime.mjs"]
        }
      ],
      "tests": { "command": ["node", "--test", "--test-reporter=tap"], "timeoutMs": 120000 }
    }
  }
}
```

Test authenticity (generic and config-driven, no language name or extension list in the core engine): tests must execute the declared authoritative implementation or declared generated artifacts. For every worktree file (tracked or untracked, non-ignored, present on disk), any file whose file-name stem matches an authoritative source's stem that is neither in the authoritative source selection, matched by a generated artifact pattern, nor a test path is refused coded `ATLAS_PROVING_UNDECLARED_RUNTIME_DUPLICATE` naming both files, before any run folder or write. This detects same-stem hand-maintained runtime twins beside authoritative sources; a declared, reproducibly generated artifact is exempt. The selected authoritative source paths and hashes are digested (`authoritativeSourceDigest`) and bound into the proof.

Outcome trust boundary: `outcome.json` is untrusted until validated. It must parse against the porting writer shape, its run id must equal its folder name, selection is by folder name newest first, its worktree path must resolve exactly to `.atlas/port-worktrees/<item>-<run-id>` (never the target main checkout, never inside the source), its base commit must verify and be an ancestor-or-equal of HEAD, a committed outcome must record a head commit equal to the current HEAD, an uncommitted outcome must sit at HEAD equal to its base, and a recorded branch must match the worktree branch. Any malformed or mismatched outcome refuses coded (`ATLAS_PROVING_OUTCOME_INVALID` or `ATLAS_PROVING_WORKTREE_MISMATCH`) writing nothing: no proof, no job, no event. The item must be assigned and the caller must be its holder.

Passed semantics, exact: a check is recorded passed only when the test exit code is 0 AND a positive executed-test count was parsed from the test output AND the skipped count is known to be exactly 0. Anything else (non-zero exit, `tests:unknown`, `skipped:unknown`, or skipped above 0) records FAILED checks whose evidence names the reasons, outcome failed, CLI exit 1, and derivation blocks the item. Counts parse only from anchored runner summary lines: node:test `# pass`/`# fail`/`# skipped` lines; the node:test spec reporter summary lines (`ℹ tests`, `ℹ pass`, `ℹ fail`, `ℹ skipped`, with `ℹ cancelled` and `ℹ todo` when printed: the complete set must be present and pass plus fail plus cancelled plus skipped plus todo must equal the tests total, else both counts stay unknown; in both node:test branches a duplicated summary name, or any parsed count that is not a safe integer, also leaves both counts unknown); the Jest `Tests:` line (executed is passed plus failed, never the total); TAP ok/not ok lines (`# SKIP` directives count as skipped, no skip line means skipped unknown); the pytest final summary line; and go test package lines (`ok`/`FAIL` packages count as executed packages, `--- SKIP:` lines count as skipped when present, else unknown). TAP plans and Jest totals are never executed counts. Suite-level mapping is disclosed, not fabricated: the one suite run covers every criterion in the item's current criteria entries (the job sheet behaviours), each check passes only under the passed semantics above, and no per-test mapping is invented. Tiers and exceptions are preserved from the item's existing proof (the accepted mapping wrote them) and are never invented here; with no proof yet, tiers and exceptions are empty and derivation blocks honestly. No breach approver is ever set.

Output capture and digest: validation stdout and stderr land per command in `.atlas/runs/<prove-run-id>/validation-<id>.log`, and test stdout and stderr land in `.atlas/runs/<prove-run-id>/test-output.log`. Each behaviour check evidence string is `porting test run <prove-run-id>: <argv joined> exit <n> skipped:<count or unknown> tests:<executed(n) or unknown> tree:<hash> validation:<passed>/<configured> config:<validation-config-digest> sha256:<digest> log:<path relative to the workspace root, for example .atlas/runs/<prove-run-id>/test-output.log>`, plus `FAILED: <reasons>` when the run did not pass. The test digest is sha256 over the JSON-stringified argv, the exit code, the pre-test worktree HEAD, and the exact test log bytes (recomputable from the log file).

Proof binding fields (`proof.authoritativeValidation`, written by every new prove run and optional so historical proof records parse, render and digest unchanged): `contractVersion` (1), `implementationRevision` (`portingRunId`, `branch`, `baseCommit`, `headCommit`, `treeHash`, `authoritativeSourceCount`, `authoritativeSourceDigest`), `configDigest` (SHA-256 over the canonical JSON of the effective config), `config` (the effective contract: `sources`, `validationCommands`, `generatedArtifacts`, `tests` including `checkKind`), `validationResults` (one entry per command: `id`, `argv`, `exitCode`, `outcome` `passed` or `failed`, `startedAt`, `endedAt`, `durationMs`, workspace-relative `logPath`, `logDigest` SHA-256 of the log bytes), `generatedArtifacts` (one entry per declaration: `id`, resolved `sources` and `artifacts` as `{ path, sha256 }` lists, `reproduce` argv, `state` `reproduced`), and `tests` (`command`, `checkKind`, optional `timeoutMs`). The proof digest includes this binding naturally through the proof record; the owner approval fields stay excluded, so approval semantics do not change. The item read route (`GET /api/items/:id`) returns `authoritativeValidation` beside `proof` and `proofDigest` (null for historical proofs without it), and CLI `atlas run prove` text prints validation and revision lines while `--json` carries `validationConfigDigest`, `validationResults`, `generatedArtifacts` and `authoritativeValidation`.

Leanness is computed before the test run (the tree snapshot at the proven HEAD) and the tree is verified unchanged after it (same HEAD and same status); a test run that mutates the tree refuses coded (`ATLAS_PROVING_TREE_CHANGED`) with no proof. Leanness figures are production and test lines added plus deleted in the diff from the base commit plus untracked files, split by a documented path heuristic (`test`, `tests`, `__tests__`, `spec`, `e2e` or `__mocks__` segment, a `.test.` or `.spec.` infix, Python `test_*.py`, or Go `*_test.go`). Single-use helpers are names declared by an added declaration (JS/TS function, const arrow or class; Python `def`; Go `func`) in a production file whose name occurs exactly once across production sources (tracked files searched with `git grep -w` through the exec helper, untracked production files read directly; bounded at 500 files and 8 MB of untracked content). Any leanness git failure or bound hit refuses coded (`ATLAS_PROVING_LEANNESS_UNAVAILABLE`) naming the bound, before any test runs: an empty helper list means analysed-and-none, never not-analysed, and 0/0 is never presented as clean. Heuristic limits: multi-line signatures and non-arrow function expressions are not recognised declarations, and the path heuristic can misclassify files in either direction as documented in `src/core/porting/prove.ts`.

Outcome states stay distinct and no missing evidence reads as a pass: passed (exit 0, executed above 0, skipped known 0), failed (any other completed test run, checks recorded failed naming the reasons), unavailable (spawn failure or missing binary, coded refusal, no proof), and not-configured (no test command or no authoritative contract, coded refusal, no proof). Validation and authenticity refusals happen before any proof is recorded and write no proof: missing contract (`ATLAS_PROVING_VALIDATION_CONFIG_MISSING`), config/source-selection mismatch (`ATLAS_PROVING_VALIDATION_CONFIG_MISMATCH`), validation binary missing (`ATLAS_PROVING_VALIDATION_BINARY_MISSING`), validation non-zero exit (`ATLAS_PROVING_VALIDATION_FAILED`), validation timeout/stopped/unavailable/cancelled (`ATLAS_PROVING_VALIDATION_TIMEOUT`, `ATLAS_PROVING_VALIDATION_STOPPED`, `ATLAS_PROVING_VALIDATION_UNAVAILABLE`, `ATLAS_RUN_CANCELLED`), undeclared runtime duplicate (`ATLAS_PROVING_UNDECLARED_RUNTIME_DUPLICATE`), stale generated artifact (`ATLAS_PROVING_GENERATED_ARTIFACT_STALE`), invalid generated artifact declaration or reproduce failure (`ATLAS_PROVING_GENERATED_ARTIFACT_INVALID`), and tree mutation by validation (`ATLAS_PROVING_TREE_CHANGED`). A test run stopped by timeout, output cap, or abort writes a stopped note as its log, lands a job record and a `porting.proofGenerated` event carrying the error, and refuses coded with no proof; abort kills the test process tree. A completed run lands the board return (with the authoritative validation binding preserved) plus a `porting.proofGenerated` event (prove run id, porting run id, argv, check kind, exit code, outcome, fail reasons, skipped, testsExecuted, digest, log path, check counts, commits, leanness, validation config digest, validation results, generated artifacts, authoritative revision) and a job record of type `prove` started by the holder (runner and model null). Nothing here approves an exception, a breach, or done: owner gates stay human. Output (text): the prove run and item, holder, porting run, outcome with test exit, passed and total checks, fail reasons when failed, skipped (unknown when unparsed), tests executed or unknown, worktree, base and head commits, command, validation command count and config digest with each command line, generated artifact mapping count, authoritative revision, evidence digest, log path, leanness, and the derived board card. Output (JSON): the structured result including outcome, failReasons, skipped, testsExecuted, validationConfigDigest, validationResults, generatedArtifacts, authoritativeValidation and the derived card, or with the dry-run option the plan object (including validationConfig and validationConfigDigest) with `dryRun` true. Exit codes: 0 when the outcome is passed and on a dry run. 1 when the outcome is failed, a run is stopped or mutated the tree, and on coded refusals (not assigned, holder mismatch, invalid or missing outcome, worktree mismatch, leanness unavailable, missing validation contract, config mismatch, validation failure or binary missing or timeout, undeclared runtime duplicate, stale or invalid generated artifact, no test command, missing test binary, spawn unavailable). 2 on usage errors (missing `--item`, a bad `--timeout` or `--check-kind`, an empty or space-form dash-led `--test-command` part, an unknown flag).

### atlas run promote

Governed promotion (ticket #159): `atlas run promote --item <id>` commits the proven, uncommitted porting worktree diff on its own `port/<item>-<run>` branch and then fast-forwards the assigned target checkout HEAD to that commit with a fast-forward-only git merge, so the sequence port, prove, promote, build, mapping needs zero manual git and `atlas build` pins the promoted target HEAD naturally. Porting adapters are edit-only and never commit, and proving never commits either, so without promotion proven work stays invisible to the build. Gates run in order, each a coded refusal writing nothing before the commit step: the latest successful porting outcome for the item (scanned from `.atlas/runs` by folder name newest first and validated against the porting writer shape; a malformed outcome refuses with `ATLAS_PORTING_PROMOTE_OUTCOME_INVALID`, no successful outcome with `ATLAS_PORTING_PROMOTE_NO_OUTCOME`, and the recorded worktree path must be the canonical `.atlas/port-worktrees/<item>-<run>` path); the assignment must still be held by that outcome's agent (promotion acts on behalf of that holder's proven work, so released or reassigned assignments refuse with `ATLAS_PORTING_PROMOTE_HOLDER_MISMATCH`); the item proof must exist with at least one behaviour check and every check passed (machine prove evidence, results only, matching the prove semantics; missing or failed proof refuses with `ATLAS_PORTING_NOT_PROVEN`); and the recorded worktree must exist, be its git toplevel, share the assignment target's common git dir, and sit on the recorded branch (else `ATLAS_PORTING_PROMOTE_WORKTREE_MISMATCH`). A present `port-bundle-<run>.json` transport artifact in the worktree status refuses with `ATLAS_PORTING_PROMOTE_BUNDLE_ARTIFACT` naming it, rather than committing Atlas transport into the target.

Execution: `git add -A` in the worktree (gitignore respected). When the worktree HEAD still equals the outcome base commit and nothing is staged, promotion refuses with `ATLAS_PORTING_NOTHING_TO_PROMOTE` and makes no commit. When the porting run already committed its tip on the branch (a clean tree ahead of base), that tip is promoted as-is and Atlas commits nothing new. Otherwise Atlas commits with subject `feat: port <item title> (<item id>)` and a body naming the Port Atlas item, the porting run, the branch, and the base commit; identity is the target repository's configured `user.name` and `user.email` when both are set, else a per-invocation fallback (`-c` flags on the commit command only, never written to any git config) for kanitmann01. The fast-forward is a fast-forward-only git merge of the branch in the target checkout, never a force: a diverged or non-fast-forward target refuses with `ATLAS_PORTING_PROMOTE_DIVERGED`, the promotion commit stays on the port branch with the worktree kept for inspection or retry, and the refusal verifies the target HEAD is unchanged. No source file is ever written. A successful promotion appends a `porting.promoted` event (item, porting run, commit, branch, target HEAD before and after, base commit, worktree and target paths, changed files) and lands a job record of type `promote` started by the holder; the worktree and branch are left in place (cleanup is a later operations step) and the result records their paths. The landed promotion then releases the holder's assignment; when the item was reassigned meanwhile or the release failed, the event and structured result carry `skippedQueueRelease: true` (with `queueReleased: false`) and text output prints a release-skipped line. Output (text): the item and title, holder, porting run, branch, commit, target HEAD before and after, worktree path, changed files, and the release-skipped line when it applies. Output (JSON): the structured result, or with the dry-run option the plan object with `dryRun` true naming the item, worktree, branch, base and worktree HEAD, target HEAD, status lines, and changed files. Exit codes: 0 when promoted and on a dry run (a dry run writes nothing: no commit, no event, no job, no target change). 1 on coded refusals (invalid or missing outcome, holder mismatch, not proven, worktree mismatch, bundle artifact present, nothing to promote, diverged target, git failure). 2 on usage errors (missing `--item`, an unknown flag).

The preflight always comes first, as text or as the first JSON document: the task, the build and source pin line, the runner that would be used and why (override, preferred, or detected, with not-installed or no-adapter tags), slice count, how many slices are cached, a content-based token estimate, and the concurrency. Each slice line reports files included of total and characters included of total, and anything the slice bound cut.

Without confirmation a run does not start: interactively it asks, and a refusal prints `run not started` and exits 0; non-interactively it is a usage error telling you to pass the confirmation option or the dry-run option. A started run writes a run folder under `.atlas/runs/<run-id>/` (swarm processes run there, never inside either repository), caches slice results by input digest so identical slices are skipped on a rerun, appends run and call events to `registry/events.jsonl`, and stores one proposal file per slice in the cache. Identical slice bundles are collapsed: one slice runs and serves its aliases.

Slice bounds at this build (D11): at most 40 files per slice, a 4,000-character window per file, and 30,000 characters of excerpts per slice. The 30,000 bound is interim and owner-gated (issue #56); every preflight reports what a bound left out.

Output (text): the preflight, one line per slice as it settles in a real run, then the run id and task, runner, slice count with cached count, tokens used beside the estimate, the outcome, failed slice keys when any, kept-work note on cancellation, the error code line when the run failed, and proposal ids. Output (JSON): the preflight document, then the result document (runId, task, runner, outcome, build, source, slices, cached, failed, tokensUsed, estimatedTokens, basis, concurrency, startedAt, endedAt, proposals, sliceResults, and error when present).

Exit codes: 0 when the outcome is succeeded, on a dry run, and on an interactive refusal to start. 1 when the outcome is failed or cancelled, when there is no build or the pinned source export is missing, or when the chosen runner has no adapter or is not installed. 2 on usage errors (missing or unknown task name, bad concurrency, unknown flag, unconfirmed non-interactive run, and for `advisor`: a missing or unknown `--item` id, an item citing no readable source file or files in more than one module, `--item` on a task that does not scope to one item, or `--only` beside `--item` on an `advisor` or `mapping` run).

## atlas mcp

Serves the checklist MCP tools over stdio for coding agents, speaking only the MCP protocol on stdout until stdin closes. Run it from the workspace directory; the workspace is the process working directory. There is no HTTP listener and no port.

Arguments: none of its own. Only the global options apply, and stdout stays protocol-only regardless.

Setup for a coding agent: point the agent's MCP client at this command in the workspace, for example a server entry whose command is `node`, whose arguments are the absolute path of `src/cli/main.ts` followed by `mcp`, and whose working directory is the workspace. Read tools never write. The single writing tool is the tick tool; its rules are in the MCP section below.

Output: JSON-RPC messages on stdout. Errors from a tool return as tool results with `isError` and the coded anatomy in text; the protocol stream itself is not polluted with prose.

Exit codes: 0 when stdin closes and the server shuts down. 1 when the workspace config is missing or invalid. 2 on usage errors.

## atlas publish-checklist

Writes the tracked checklist record (`registry/checklist.json`) to the configured Markdown path inside the target repository, and changes nothing else there. The file is replaced atomically through a temporary sibling in the same folder, with stable entry ids in HTML comments and one checkbox per entry in tree order.

Arguments:

- `--check`: report drift (ids that differ) without writing; exits 1 on drift.
- `--checklist-path <path>`: path inside the target repository (default: the configured checklist path, or `docs/port-checklist.md`).

Publishing is the only command in this reference that writes inside the target repository, and it writes only that one file. The path must resolve inside the target; a path escaping through a junction or symlink is refused. In check mode nothing is written on either side, and the differing ids are listed.

Output (text): the published entry count and path, or in check mode either the matching line or a drift header with one differing id per line. Output (JSON): the publish result, or the drift report object in check mode.

Exit codes: 0 on success, and in check mode when the published file matches the registry (a missing published file counts as drift unless the registry is empty). 1 on drift in check mode, or when the checklist record or target cannot be read or written. 2 on usage errors.

## atlas pull-checklist

Imports ticked boxes from the published checklist back into the tracked checklist record. Only ticks are imported: an unticked box in the file changes nothing, so hand edits to titles or unticking round-trip as no change. Pull writes only the checklist record, never a port item, so no owner approval field on any proof record can be set through it (D26).

Arguments:

- `--check`: report drift (ids that differ) without writing; exits 1 on drift.
- `--checklist-path <path>`: path inside the target repository (default: the configured checklist path, or `docs/port-checklist.md`).

The round trip is: publish, tick boxes in the target file by hand (or let an agent tick through MCP, which writes the record directly), pull to import the ticks, and publish again to converge. Check mode on either checklist command compares the same two sides and reports the ids whose tick state differs.

Output (text): the pulled path and the imported ticked entry ids, or in check mode the matching or drift lines as publish prints them. Output (JSON): the pull result (path and imported ids), or the drift report object in check mode.

Exit codes: 0 on success and on no-drift in check mode. 1 on drift in check mode, or when the published file is missing or unreadable outside check mode. 2 on usage errors.

## Faithful transfer and the settings pair

Faithful transfer (CONTEXT.md, D12, D13) is the standard for the whole tool: the new system must show the same observable behaviour as the old system today. Observable means what people read, the results they get, error behaviour, and promises made to other systems. Internal code shape follows the new project's conventions and may differ freely; module boundaries, connections, and data mappings must follow the mapped tiers, and deviation from the map is an exception.

The project pair is chosen in settings, not built into the tool (D18, which supersedes D3). `atlas.config.json` holds exactly one source repository and one target repository, each with a settings name, a path, a role, and a GitHub owner and name, plus the substrate adapter kind, the preferred runner, and an optional checklist path. Node ids use the configured repository token, so a workspace initialised with different folder names builds under its own names; a renamed-pair test proves this path. The tracked config in this repository (source `agent-desk`, target `nexuus-bot`) is the current proving case only. Decisions, criteria, and proof rules never mention the proving pair by name in their logic.

## The pinned, read-only source

The source project is read once from pinned copies and is otherwise left alone (D20):

- Build pins a commit, exports that tree into the workspace cache, and extracts from the export. Extractors receive the export directory, never the live repository, so a moving source checkout cannot drift the graph mid-build.
- The source is never edited by any command, never tested by running it (behaviour checks run against the new code only), and never revisited after an item is ported. What happens to the source afterwards is outside this tool; there is no retirement tracking.
- Writes happen only in the new target project: the checklist publish path above, and the porting work itself, which coding agents do in the target. Queue assignment refuses any execution target that resolves inside the pinned source checkout.
- Swarm processes run in a run folder inside the workspace cache, never inside either repository (D19), so a stray working directory cannot write into the source by accident.

Git plumbing available to extractors is read-only by construction (fixed read-only commands on a revision passed as a value), and sync reads the target over the `gh` API rather than touching its working tree.

## Tier maps and module selection

The knowledge graph has four tiers (D14). Each tier is mapped and compared on its own terms, and every tier entry for a new item traces to exactly its old item.

- **Tier 0, capability:** what the system does, grouped by business area and section. This is the level at which the owner chooses which piece to port, in business terms. Put into the live build by a deterministic pass: capability sections come from screen href segments, and an unclassifiable screen is shown as unknown rather than guessed. Expectation for non-screen sources: a library, CLI or service with no screens produces no Capability nodes at all, because capability sections are derived from screens and there are none to group, and its screen and action counts are zero or meaningless. That is the expected state, not missing data: the Port map capabilities entry says so in plain words ("a source with no screens ... has none by design") and points at the All files entry instead, so select files or discovered features (see Module selection below). The Unknown section label is only for a screen that exists but whose address has no section name.
- **Tier 1, component:** the main parts and how they connect (front end, back end, data stores, outside services). Component edges are the ones the registries already imply.
- **Tier 2, code connections:** classes, functions, and modules inside each part, and who calls or depends on whom. Code connections are classified from substrate labels only (a callable marker means function, a bare PascalCase name means class); anything else is shown as unknown.
- **Tier 3, data points:** each individual value inside a piece of code, where it comes from, how it changes, and where it goes. The deterministic Tier 3 scanner covers Python (`.py`), the TypeScript/JavaScript script family, and Go (`.go`: named parameters with any receiver skipped, `:=` and `=` assignments, typed `var` declarations recording their named targets without leaking type tokens or `_` while right-hand reads still count, `range` and classic loop targets, named result groups read as parameters, the blank identifier `_` skipped as a data point, returns and reads; multi-line block comments and backtick raw strings are stripped across lines with line numbers kept stable; predeclared Go type names and local type names declared by skipped local type blocks (`type Foo struct`, `type Alias = ...`, grouped `type (...)` including single-line `type ( A int; B string )`) are excluded from data points (unless a nested local type shadows an existing parameter or named result, which is kept), and one-line closure signatures are scrubbed only when they are actual function literals, not function types (including parenthesized conversions, map/slice element types and multiple `func` tokens on one line), with closure parameters and named results scoped to their closure body so reads inside the closure are suppressed while genuine outer reads of the same name still count, selector members like `globalUser.x` are never matched as closure parameters, and whitespace around `.` is consumed when blanking a parameter receiver chain; documented limits: closures and local type declarations are still not separated from the enclosing body, so closure-body assignments fold into the outer scan and multi-line closure signatures still leak their tokens, a `var (...)` block is not parsed as declarations, and an `if` init target records as a read rather than an assignment). Files in other languages are skipped and counted in the build summary, so a repository in such a language extracts no Tier 3 nodes of its own: at mapping time that tier is then unavailable on that side (excepted with the recorded "tier not present in source/target extraction" reason, never silently accrued as missing), exactly like Tier 0 or Tier 1 on a repository that extracts none.

Old-to-new traces in the tier pass are made only where names match exactly; a near match stays unmatched and visible. The build report's tier pass line counts what was added and classified per tier.

Module selection is an owner choice. In the console Port map, capability rows are browsing entries only: open a capability, then select one file inside it (the select-as-migration-unit action on the file) to derive the work item the rest of the loop (criteria, queue, proof) hangs off, or select a discovered feature whole from the Features screen (GET /api/features, ticket #155), which derives its unit or asks which one file to start with. The CLI twin is `atlas item select` (see `atlas item` above) with `--node` and/or `--feature`; there is no capability-row selection in either surface, and no suggestion mechanism picks modules automatically. The faithful-transfer consequence: a port judged at screen level alone could pass while inner connections and data handling changed, which is why Done requires conformance at every tier (next sections).

## Criteria, advisor notes, and the approval gate

Acceptance criteria are drafted per item before porting begins (D21). Each entry states the current behaviour from the old code beside the expected behaviour in the new code, and every entry can be checked. Criteria carry a revision; the owner approves a revision, and an approval for an older revision never passes newer text.

An advisor pass over the module in a job sheet changes nothing and emits risk notes only. Every advisor note must be dispositioned before the gate passes: either converted to a named check (its disposition names a criterion that exists in the entries) or explicitly waived by the owner. A converted note pointing at a criterion that is not in the entries blocks the gate by name.

The criteria gate passes only when all of these hold, and its blockers are named in this order: criteria are recorded with at least one entry; every advisor note is converted or waived; the owner approved the current revision. Porting may be queued only when the gate passes, and queue readiness re-checks it (see the queue section). `atlas status` prints the gate state per item.

Criteria are written in exactly one place: the criteria section of the proof detail surface in the console (D32), which is also where advisor notes are converted, waived, and approved. There is no CLI criteria command; the CLI reads gate state, it does not write criteria.

## Job sheets, the queue, the board, and assignment

Porting runs as a controlled swarm under a queue, a board, and gates (D19, D24). Port Atlas prepares and checks; coding agents port, one assigned job sheet at a time, working only in the new target project.

A job sheet is the full instruction set for one piece: the exact old material to translate, the behaviour to preserve and the checks to run, the target project's conventions, what done means, approved exceptions, and the advisor notes with their dispositions. It is an immutable, revisioned snapshot generated from the item, its approved criteria revision, and its advisor dispositions, stored with its queue entry in the tracked `registry/queue.json`. A criteria change while the item waits generates the next revision; a sheet already handed out never changes under its holder.

The queue orders by the item's dependencies first (`dependsOn`), then Tier 0 capability section, then item id. An item is ready when the criteria gate passes and every dependency is done (verified, or skipped) or absent; gate blockers and dependency blockers are named distinctly. `atlas status` prints each queued item's state, holder, sheet revision, and readiness.

Assignment (over the console queue surface, recorded in D34) is a claim and hand-off record: the queue itself launches no coding agent. Since ticket #149 the porting service (`atlas run port`) may launch native porting execution for the assignment holder, consuming the stored job sheet and assignment (see the port section), and since ticket #150 the proving service (`atlas run prove`) may return machine-generated proof for that assignment (see the prove section); claim semantics are otherwise unchanged. Its rules: the agent id is required; the target path defaults to the configured target repository and is refused when it resolves inside the pinned source checkout, and for porting it must be the target git worktree root itself, never a folder inside it; the concurrency limit defaults to 1 simultaneous assignment and is configurable per call; the same item is never assigned twice. Release returns the item to waiting with its job sheet kept; remove takes a waiting item out of the queue. Every refusal (not queued, already assigned, not ready with its blockers named, limit reached) writes nothing. Runner awareness (ticket #155): the console queue form names the workspace preferred runner and warns before assignment when that runner cannot port (only opencode, claude and codex can; hermes and pi refuse porting by name), so the refusal cannot arrive unknowing after the assignment paperwork; the form also states the target path constraints above instead of leaving them to this reference.

Preview is the dry run of assignment: it returns exactly the hand-off assignment would give (job sheet, agent, target, queue position) and writes nothing. A preview taken before a criteria change is marked stale in the form and a fresh preview is required before assigning.

Board columns are **waiting, in progress, being checked, blocked, done**. They are derived, never set (D25): there is no drag and no status setter on the board. The only movements are queue assignment, the agent return of proof, and the three owner gate actions (exception approval, leanness approval, final confirmation). An agent return strips every owner approval field from the submitted proof, so an agent cannot approve its own work. See the next section for the derivation rules and for how board columns differ from lifecycle statuses.

## Status lifecycle and board columns

Two vocabularies exist and must not be mixed (D29). Labelling them per surface is deliberate: no surface silently renames a lifecycle status to a board column name or the reverse, and a lifecycle count and a board column count never share one number or slot.

The eight **lifecycle statuses** are the status engine's vocabulary: `unassessed`, `missing`, `planned`, `inport`, `inreview`, `ported`, `verified`, `skipped`. Only a hand-set status override is stored; every other lifecycle status is derived by the engine from the item's links, ticket facts, parity, and proof record. `ported` means code has landed; it is progress, not done. `verified` is the only proof-driven lifecycle done state, reached when a typed proof record has no blockers.

The five **board columns** are a derived projection of lifecycle status, proof, criteria gate, and queue facts together (D25), first match wins:

1. **Done:** the proof record has no blockers and the engine verifies the item. Both halves are required, so a hand-set `verified` override with incomplete proof is not done.
2. **Blocked (gate bypass):** a `verified` status override while proof is incomplete or absent; the attempt stays visible with the proof gaps named.
3. **Blocked (failing proof):** a returned proof record with any blocker other than the missing owner confirmation (a failing check, a missing tier, an unapproved exception or leanness breach, unrecorded leanness).
4. **Blocked (criteria gate):** the gate fails while an agent holds the job sheet, or while returned proof awaits owner confirmation.
5. **Being checked:** returned proof passes apart from the owner's separate confirmation, which is the only remaining blocker.
6. **In progress:** an agent holds the job sheet and no proof has returned yet.
7. **Waiting:** everything else, with queue readiness blockers or gate blockers named.

Skipped items carry no board column; they stay on the items surface. Per-surface labelling (D29): the Board shows board columns only; Items shows the derived board column and its blockers as primary, queue state labelled as queue state, and lifecycle status only as a labelled secondary; proof detail shows both vocabularies, each labelled; Overview counts carry their vocabulary in the label. In `atlas status`, per-item lines show the lifecycle status with its criteria-gate note, while the totals count proof-verified done.

## Done derivation from the proof record

An item is done only when the whole proof record passes and the owner confirms (D15, D17, D22). Done derives from the proof record, together as one record per item:

1. **Behaviour checks against the new code.** At least one recorded check, each with a result. Checks are unit, integration, or recorded manual scenarios run against the new system. A failed check blocks done by name.
2. **Per-tier conformance.** An entry for each of Tier 0, Tier 1, Tier 2, Tier 3, judged per tier (D14). `matched` passes; `missing` blocks; `excepted` passes only with an approved exception recorded for that tier.
3. **Approved exceptions.** Every deliberate difference from the source behaviour records the source behaviour, the target difference, and the reason, and stays visible on the item; an unapproved difference blocks done (D16). Done never hides an exception.
4. **Leanness.** Recorded per finished item: single-use helpers, and production and test sizes from the pull request. An unapproved leanness breach blocks done; an approved one stays visible (D17).
5. **Owner confirmation.** Held by the owner alone. No agent and no green test run can declare done on the owner's behalf; an agent return has every owner approval field stripped before it is stored (D25).

Explicit negatives, each of which blocks or simply does not count:

- **Not free text.** A note, comment, or prose claim of completion is not proof. Free-text verification no longer exists in the derivation.
- **Not target future goals.** Evidence pointing at the target's future-goals documents (North Star documents) is refused as proof by name, and those documents are not criteria sources either (D12). They measure where the new project wants to go, not whether the old behaviour survived.
- **Not borrowed parity.** Link parity and closed tickets are progress signals in the lifecycle engine; they never satisfy the proof record, so an item cannot become done from a link looking finished.
- **Not ticket state or links alone.** Open, closed, or merged linked tickets move lifecycle statuses such as planned or ported; done still requires the complete proof record plus owner confirmation, and the board derivation rechecks proof completeness even when the lifecycle status says verified.
- **Not old-code execution.** The source is never run to produce evidence; checks run against the new code, judged against criteria written from the pinned source beforehand.

The proof digest (D30) is a SHA-256 over the canonical proof record excluding the owner approval fields, issued server-side when an item is read, so gate actions act on the proof the caller actually saw and approvals do not invalidate a read digest. In plain words: the digest is a fingerprint of the proof content; it changes only when the proof content changes (a new return replaces the record), never when an owner approval is added, and a gate action carrying an older fingerprint is refused as stale before writing. The proof detail explains this beside the hex value (ticket #155); `atlas status --item <id>` prints the same digest for the command-line confirm-done.

## Document readers as criteria sources

Documented-flow parsers that describe source behaviour are registered as criteria sources in the build (D23): the source MVP walk, the PRD surfaces and actions, and ticket specs on the source side, and the target dispatch list and end-to-end titles on the target side. Their parsed Flow and FlowStep records live as graph nodes rebuilt from the pinned exports on every build: the document is the truth, a rebuild re-parses and rewrites the parsed records, and no separate registry writer exists for parsed flows yet (D23 supersedes the storage sentence of D8; D8's rebuild rule still governs once a writer lands: re-parse parsed, never rewrite confirmed, never read proposed).

The exclusion is explicit: the North Star parser stays unregistered code. Target future-goals documents are neither proof nor criteria sources for source behaviour (D12), because criteria state what the old system does now and what the new system must do in its place. Document readers feed criteria for source behaviour only; anything describing where the target wants to go in future is out of scope for the gate and for Done.

## MCP setup and proof-record ticking

`atlas mcp` (see its command section above for setup) serves six tools over stdio against the same tracked checklist store the console edits. Reads never write; the tick tool is the only writing tool (D26).

| Tool | Inputs | Returns |
|---|---|---|
| `port_checklist_list` | none | Every checklist entry in tree order (id, title, parent, item and ticket links, criteria revision, done_when, proof reference, status, rev) plus done-of-total progress |
| `port_checklist_show` | entry id | One entry in full, including the agent holding its item job sheet, the item's current criteria revision, and the proof references its item proof record carries |
| `port_item_show` | item id | One port item in full: links, tickets, acceptance criteria, and its proof record |
| `port_item_criteria_show` | item id | The item's criteria revision, current-versus-expected entries, and advisor-note dispositions (null criteria at revision 0 when none are recorded) |
| `port_checklist_tick` | entry id, agent identity, proof reference, expected revisions | The updated entry after ticking (the only writing tool) |
| `port_ticket_show` | ticket number | What the workspace knows about that ticket: synced cache record and facts when present, plus referencing items and checklist entries |

Tick rules, enforced by the core checklist store and identical for console, CLI, and MCP: the entry must be linked to an item (an unlinked entry is refused); the caller must be the agent holding the linked item's job sheet; the proof reference must be a reference the item's proof record carries (a behaviour-check evidence pointer or a tier pointer); the expected entry revision and expected criteria revision must both be current. Every refusal writes nothing and names the current revision. A tick never writes the item, so ticking cannot set any owner approval field: ticking records that proof-backed work is claimed done in the checklist; it does not manufacture Done, which still derives from the proof record and owner confirmation.

## Security model

Documented from `src/server/serve.ts`, `src/server/session.ts`, `src/server/security.ts`, and the app wiring:

- **Loopback only.** The server binds 127.0.0.1 and nothing else, on an ephemeral port unless a port is chosen at launch.
- **Per-launch one-time token.** Each launch mints one random token, printed once inside the served URL's fragment. The console page exchanges it at the session endpoint; a successful exchange kills the token, and any later use is refused. A wrong token changes nothing.
- **HttpOnly cookie.** The exchange sets one random cookie value (HttpOnly, SameSite=Strict, path `/`; not Secure, because loopback has no TLS) kept in server memory only. API routes require that cookie; the health and session endpoints are the only exemptions.
- **Origin and Host guards.** Every request's Host must be the loopback authority the server bound, and any Origin header must equal the console's own origin. State-changing requests must carry an Origin header at all, so a foreign page cannot drive the console.
- **Response headers.** Every response, rejections included, carries a Content-Security-Policy of `default-src 'self'`, nosniff content-type handling, and a no-referrer policy. No CORS header is ever sent.
- **Pins.** Graph facts come from pinned commits exported into the cache; a build never reads a moving live tree as its source of truth, and status names both the pin and the live head so drift is visible instead of silent.

## Adding a registry adapter

Registry and document extractors share one interface (`Extractor` in `src/extract/extractor.ts`). An adapter provides:

- `name`: recorded in each node's extractor field and in the build report.
- `repo`: the repository whose pinned export it reads (the bound settings name, so a renamed pair works unchanged).
- `kind`: `registry` for structured registries, `document` for prose parsers.
- `run(input)`: returns nodes, edges, issues, and a free-form summary count object for the build report. The input carries the pinned export directory (never the live repository), the pinned commit, every export of the build by repository name, read-only git plumbing by repository name, and the bound source and target settings names.

Registration is the single ordered list in `registeredExtractorsFor` (`src/extract/build.ts`), which binds five slots to the settings pair: `sourceRegistry`, `targetRegistry`, `sourceFlows`, `targetFlows`, and `decisions`. Each slot names a factory by its adapter kind in `atlas.config.json` under `adapters`; the kinds table lives in `src/core/workspace/config.ts` (`ADAPTER_KINDS`), whose first entry per slot is the default. To add an adapter: implement the interface, add its factory to the slot's factory table, add the kind string to `ADAPTER_KINDS` and to the settings schema validation, then select it by writing the kind into the workspace config. An unknown kind in a slot is a coded config error naming the known kinds.

Adapter behaviour rules: issues are warnings listed in the build report, never fatal; a thrown error fails the build. An extractor edge whose endpoint is not a node of the combined graph is dropped, counted per extractor, and reported as a warning; it never fails the build (D6). The substrate adapters (graphify, graphify-ts) are a separate seam in `src/extract/substrate/`; registry adapters run after the substrate step over its exports. Copying an existing slot implementation is the intended starting point: each current slot also registers an alias kind that runs the same implementation under a second name, which is the pattern to follow when a selection must be visible in the build summary.

## Adding a runner adapter

A runner is one adapter over one coding-agent CLI, behind the `Runner` interface in `src/swarm/runner.ts`. The swarm module is the only code that invokes a runner CLI, and it only ever sees this interface. An adapter provides:

- `name`: the runner name settings and the run command select by.
- `detect()`: whether the CLI is available on this machine.
- `run(bundle, options)`: runs one already-serialized bundle and yields validated events until the CLI ends. Options carry the working directory (the run folder, never a repository, for read-only swarm runs; the isolated target worktree for a porting run), a mode (`read-only` by default, or `worktree` for ticket #149 porting execution), an optional model, a timeout (default 10 minutes; adapters kill the process after it), and a cancellation signal. The bundle is never an argument in either mode. Worktree mode is supported for Claude Code (acceptEdits for edits; general bash is not auto-approved, and inherited user or project settings, including any configured additional directories, are a recorded residual risk), Codex (workspace-write sandbox, which keeps `.git` read-only), and OpenCode (standalone-mode private server plus validated `OPENCODE_CONFIG_CONTENT` deny rules for `external_directory`, `shell`, and `edit ../**`, ticket #166; the shell tool is fully off, there is no path-based shell confinement, and the agent writes through the edit tools inside the worktree only, with Atlas capturing the diff). Claude and codex are stub-verified only, with live confinement a recorded pre-second-migration gate. Hermes and pi refuse worktree mode with `ATLAS_RUNNER_MODE_UNSUPPORTED` before spawning: they document no confinement. OpenCode read-only mode keeps its deny env payload unchanged as a non-verified control, relying on the run-folder working directory and the bundle instruction (ticket #166 decision: swarm tasks read pinned exports outside the run folder, which an `external_directory` deny would block, so read-only does not gain standalone mode).
- `cancel()`: stops the current run's CLI; later runs of the instance start fresh.

Events are a closed, boundary-validated set: started, message, usage, result (the agent's whole final text, which the task then validates as its answer), and error with a short machine-readable reason. CLI output is untrusted input and is validated at this boundary.

Registration: add the adapter to `createRunner` in `src/swarm/adapters.ts` and add or flip the runner's entry in `RUNNER_ORDER` (`src/swarm/detect.ts`), which fixes detection order and records whether an adapter exists. Current truth: every runner in `RUNNER_ORDER` has an adapter (opencode, hermes, pi, codex and claude, each `adapter: true`); detection tries opencode first, and the init default preference is hermes, a preference recorded in settings, not a promise about porting. Read-only swarm runs accept any of them; porting worktree mode accepts opencode (standalone deny rules, shell off, ticket #166), claude and codex, and refuses hermes and pi by name (see the run bullet above and `atlas run port`), which is why the console queue form warns before assignment when the preferred runner cannot port. A new adapter must also be exercised through the stub-executor test pattern in `src/swarm/` rather than against a real CLI login.

## Checklist publish and pull round trip

The checklist is one tracked record per entry in `registry/checklist.json`, carrying item and ticket links, a criteria-revision and done_when snapshot derived from the linked item, a proof reference, status, and its own revision (D26). Ticking is proof-backed (see the MCP section for the holder, proof-reference, and revision rules, which the console and CLI paths share).

The round trip between the record and the target project:

1. Publish writes the Markdown file with stable ids (HTML comments of the form used by the parser in `src/core/checklist/publish.ts`) to the configured path inside the target, defaulting to `docs/port-checklist.md`, atomically and only that file.
2. A human (or an agent that then uses the record directly) ticks boxes in the published file.
3. Pull imports ticked boxes only into the record; unticked hand edits round-trip as no change, and pull never writes an item.
4. Check mode on either command reports drift by differing ids and writes nothing, exiting 1 while drift exists.

Paths must resolve inside the target repository; escapes through symlinks or junctions are refused before any write, including for a file that does not exist yet.

## Deferred decisions

Three owner decisions are recorded as deferred. This documentation describes current behaviour only; none of the three is decided by anything here.

- **Real target ticket creation (issue #27).** Creating real issues in the target project from the queue is deferred until the owner records the decision, after the live trial outcome is recorded successful on #76. Current truth: `atlas issues preview` and `atlas issues link` preview the dry run only (title, marker, source evidence, current-versus-expected criteria, job sheet, advisor dispositions, and the would-run `gh` argv), create nothing, and write nothing; any apply or confirm flag is refused with `ATLAS_ISSUE_CREATION_DEFERRED`. When creation is authorised, created issues are to link back as navigation provenance only: creating or linking an issue never makes an item planned or Done by itself, because board state derives from the queue, the criteria gate, and the proof record.
- **Final slice bound (issue #56, interim cap 30000).** The slice character bound is interim at 30,000 characters (`MAX_SLICE_CHARS` in `src/swarm/planning.ts`, with 40 files and 4,000 characters per file window) per D11. The final bound is the owner's decision and is tracked in #56; until it is set, preflights report per-slice included and cut counts so the cost of the interim bound stays visible.
- **Live trial (issue #76).** The proof that the whole loop works on a real owner-named piece with a real coding agent is a recorded manual proof, never a CI test: the owner names the piece, criteria and advisor dispositions precede assignment, behaviour and tier proof and leanness are recorded, the owner personally confirms done, and the old project stays untouched. Its outcome is summarised on #76, and a failed outcome recorded there does not by itself authorise target ticket creation.

## Related documents

- `README.md` at the repository root: what Port Atlas is and the fresh-workspace quick start.
- `CONTEXT.md`: plain-word definitions used above.
- `docs/decisions.md`: D1 onward; the rows cited here (D11, D12 to D25, D29, D30, D32, D34) carry the reasoning.
- `docs/design-language.md`: the console design master.
