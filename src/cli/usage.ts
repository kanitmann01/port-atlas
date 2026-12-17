/** The usage text `atlas` prints with no arguments, --help or a bad command. */
export function usageText(): string {
  return `atlas: knowledge graph of a source-to-target repository port

Usage:
  atlas <command> [options]

Commands:
  init    Create the workspace: registry, cache, repositories and adapters
  build   Pin, export and extract both repositories, then load the graph
  status  Show pins, live heads, counts, staleness and the last sync (--item <id> shows one item)
  item    Work-queue writes: atlas item skip|who|edit|confirm-done|absorb|dispose-absorbed <item id> [options]; atlas item select derives a migration unit from a selection; a validation-classified workspace runs these writes as isolated validation-only simulation
  identity  Configure identities, delegation grants and workspace classification (list|init|add|grant|revoke|classify); a validation-classified workspace is the isolated replay sandbox
  discover  Discover business capabilities from the pinned source (structural plus AI grouping) and preview a capability selection; a validation-classified workspace marks discovery records validation-only
  scope   Preview, amend, approve and create capability scope plans with immutable revisions (preview|amend|approve|create|show|list); a validation-classified workspace uses the separate validation scope store
  acceptance  Author/freeze behavioural specifications and verifier-owned acceptance suites; list acceptance state; owner-only migrate-proof qualifies historical proofs; a validation-classified workspace stores verifier and owner simulation under acceptance.validation
  issues  Preview target issues from the queue, and preview linking an item into a ticket (creation deferred)
  sync    Read the target repository's issues and pull requests through gh
  serve   Start the local console on 127.0.0.1 and print its URL
  run     Run a swarm task over the graph: atlas run ontology | mining | mapping [--item <id>] | advisor --item <id> | criteria-draft [--item <id>] | criteria-draft [--item <id>] (mining proposals land in Review; accepting one records discovered features, creates no port item and starts no porting; mapping proposals record per-tier conformance on acceptance; advisor proposals land in Review for note attach; criteria-draft proposals land in Review and accepting one saves an unapproved criteria draft revision without approving criteria, converting advisor notes or starting porting); atlas run retry --job <id> resumes a failed, partial, interrupted or cancelled swarm job by retrying its failed and unstarted slices and serving cached succeeded slices from the slice cache; atlas run port --item <id> ports one assigned item in an isolated target worktree under the recorded queue concurrency limit (porting runners: opencode, claude, codex; hermes and pi are refused for porting; a configured holder presents its credential; an over-limit launch refuses with ATLAS_QUEUE_LIMIT_REACHED writing nothing); atlas run prove --item <id> runs the declared target test command in the porting worktree and returns machine-generated proof as the holder; atlas run verify --item <id> runs the verifier-owned acceptance suite against a sandbox copy of the proof-bound target worktree as a verifier identity and records independent acceptance evidence; atlas run promote --item <id> commits the proven porting worktree diff on its port branch and fast-forwards the target HEAD to it; atlas run rework --item <id> --patch <file> applies an explicit validation-only correction patch in a new canonical validation worktree and records a validation-only porting outcome; atlas run reanchor --item <id> re-anchors an old validation-only proof to the validation promotion commit recorded by its promotion event; in a validation-classified workspace every verb runs as an isolated validation-only simulation and never changes production state
  mcp     Serve the checklist MCP tools over stdio for coding agents
  publish-checklist
          Write the Markdown checklist to its configured path in the target
  pull-checklist
          Import ticked boxes from the published checklist (--check reports drift)

Global options:
  --json  Print the result as JSON (every command)
  --help  Print this usage

init options:
  --source <path>        Source repository path (required)
  --target <path>        Target repository path (required)
  --source-name <name>   Source repository name (default: its folder name)
  --target-name <name>   Target repository name (default: its folder name)
  --owner <owner>        GitHub owner when a repository has no origin remote
  --substrate <name>     Substrate adapter: graphify (default) or graphify-ts
  --runner <name>        Preferred swarm runner (default hermes; hermes and pi refuse porting, opencode/claude/codex port)

build options:
  --source-commit <rev>  Pin the source repository at this commit (default HEAD)
  --target-commit <rev>  Pin the target repository at this commit (default HEAD)
  --import <repository>=<path>
                         Import an existing graph file for a repository,
                         beside the pinned extraction (repeatable)
  --import-commit <repository>=<commit>
                         The commit the import was made at (required with
                         every --import)

sync options:
  --full  Ignore the watermark and read every issue and pull request again

status options:
  --item <id>  Show the facts of one item, including its proof record inputs

issues options:
  --apply                 Refused with ATLAS_ISSUE_CREATION_DEFERRED while creation is deferred (asks to apply a preview)
  --confirm               Refused with ATLAS_ISSUE_CREATION_DEFERRED while creation is deferred (confirms a preview)

item options:
  --identity <id>         Configured identity bound to this action (default: the workspace owner; in a validation-classified workspace owner or validation identity actions run as validation-only simulation)
  --identity-credential <token>
                          Credential of the bound identity (also ATLAS_IDENTITY_CREDENTIAL or ATLAS_IDENTITY_CREDENTIAL_FILE)
  --credential-file <path>
                          File holding the bound identity credential
  --by <actor>            Who acts, recorded in the event log (default: cli; claiming owner from another identity is refused)
  --decision <ref>        Decision reference a skip, absorption record or disposal rests on (required for skip, absorb and dispose-absorbed)
  --who <owner|agent>     Who works the item
  --title <text>          New title (edit only, a non-gate field)
  --area <area>           New Tier 0 area (edit only, a non-gate field)
  --proof-digest <hex>    Current proof digest (required for confirm-done; a stale digest is refused)
  --absorbing <item id>   Absorbing item id (required for absorb)
  --file <path>           Absorption mapping JSON file with targetRevision, proofDigest and criteria (required for absorb)
  --replace               Refresh an existing absorption mapping for the same absorbing item (absorb only)
  --node <id>             Source node id in the selection (select only, repeatable)
  --feature <id>          Discovered feature id in the selection (select only, repeatable)

identity options:
  --identity-credential <token>
                          Owner credential authenticating add, grant, revoke and classify (also ATLAS_IDENTITY_CREDENTIAL or ATLAS_IDENTITY_CREDENTIAL_FILE)
  --credential-file <path>
                          File holding the owner credential
  --id <id>               New identity id (add) or grant id (grant)
  --kind <kind>           Identity kind: owner, delegated-operator, agent, validation or verifier (add)
  --name <name>           Display name (add)
  --to <id>               Delegated-operator identity receiving the grant (grant)
  --scope <scopes>        Comma-separated authority scopes (grant)
  --evidence-revision <rev>
                          Evidence revision the delegation grant rests on (grant)
  --valid-from <iso>      Grant validity start timestamp (grant)
  --valid-until <iso>     Grant validity end timestamp (grant)
  --reason <text>         Reason for the grant (grant)
  --grant <id>            Grant id to revoke (revoke)
  --workspace <class>     Workspace classification: production or validation (classify)

discover options:
  --runner <name>       Runner to use for AI-assisted grouping (same choices as run)
  --model <name>        Model passed to the grouping runner, when one is named
  --no-ai               Run deterministic structural discovery only, without starting a runner
  --select <capability id>  Return the selection (required units, dependencies, exclusions) for one discovered capability, read-only
  --identity <id>       Configured identity bound to the discovery write (default: the workspace owner); in a validation-classified workspace an owner or validation identity runs validation-only discovery simulation
  --identity-credential <token>
                        Credential of the bound identity (also ATLAS_IDENTITY_CREDENTIAL or ATLAS_IDENTITY_CREDENTIAL_FILE)
  --credential-file <path>
                        File holding the bound identity credential

scope options:
  --plan <plan id>       Stored scope plan id (amend, approve, create, show)
  --revision <n>         Stored plan revision to approve or create
  --capability <id>      Discovered capability id to derive the preview or draft from
  --unit <unit id>       Explicit requested scope unit id (preview and amend; repeatable)
  --file <path>          Explicit requested scope file path (preview and amend; repeatable)
  --include-unit <unit id>  Unit id included beyond the selected capability (repeatable)
  --exclude-unit <unit id>  Unit id excluded from the scope (repeatable)
  --exclude-reason <text>   Reason for the matching --exclude-unit (repeatable)
  --order <unit ids>     Comma-separated execution order; every dependency must precede its dependent
  --estimate-points <n>  Owner estimate points (whole number 0 or more; needs --estimate-note)
  --estimate-note <text> Basis note for the owner estimate
  --title <text>         Plan metadata title (non-material)
  --notes <text>         Plan metadata notes (non-material)
  --non-material         Explicitly classify a metadata or estimate amendment as non-material
  --identity <id>        Configured identity bound to the scope plan write (default: the workspace owner); in a validation-classified workspace an owner or validation identity runs validation-only scope simulation
  --identity-credential <token>
                         Credential of the bound identity (also ATLAS_IDENTITY_CREDENTIAL or ATLAS_IDENTITY_CREDENTIAL_FILE)
  --credential-file <path>
                         File holding the bound identity credential
  --by <actor>           Who acts, recorded in the event log (claims of owner from another identity are refused)

acceptance options:
  --identity <id>         Configured identity bound to this action (default: the workspace owner; in a validation-classified workspace owner or validation identity actions run as validation-only simulation)
  --identity-credential <token>
                          Credential of the bound identity (also ATLAS_IDENTITY_CREDENTIAL and ATLAS_IDENTITY_CREDENTIAL_FILE)
  --credential-file <path>
                          File holding the bound identity credential
  --item <id>             Port item the specification action or list targets
  --file <path>           Behavioural specification JSON draft (spec-draft)
  --revision <n>          Specification revision (spec-resolve, spec-approve, spec-freeze)
  --escalation <id>       Escalation id the owner resolves (spec-resolve)
  --resolution <text>     Owner resolution of the escalation (spec-resolve)
  --by <actor>            Who acts, recorded on the gate record or migration audit event (default: bound identity id)
  --evidence-revision <rev>
                          Evidence revision the owner approval rests on (spec-approve, spec-resolve)
  --suite <id>            Acceptance suite id (suite-author, suite-show)
  --suite-version <n>     Acceptance suite version (suite-author, suite-show)
  --from <folder>         Verifier-authored suite draft folder holding suite.json and files (suite-author)

serve options:
  --port <n>             Bind this port instead of an ephemeral one

publish-checklist and pull-checklist options:
  --check                 Report drift (ids that differ) without writing; exits 1 on drift
  --checklist-path <path> Path inside the target repository (default: the configured
                          checklist path, or docs/port-checklist.md)

run options:
  --runner <name>       Runner to use, wins over detection (opencode, hermes, pi,
                          codex or claude; without it, detection tries them in that order)
  --model <name>        Model passed to the runner, when one is named
  --concurrency <n>     How many CLIs run at once (default 2, at most 8)
  --only <slice>        Plan and run one slice: its key, its tail (Screen/main) or an alias (refused for advisor and for mapping or criteria-draft with --item, where --item selects its one slice)
  --item <id>           Port item an advisor, mapping or criteria-draft run is scoped to (optional for mapping and criteria-draft, where it plans only that item's slice instead of every item; when present it scopes to that item's job sheet and module), the assigned item a port run consumes, the assigned item a prove run tests, the item a verify run independently verifies, or the proven item a promote run commits (required for advisor, port, prove, verify and promote; refused for ontology and mining)
  --job <id>            The failed, partial, interrupted or cancelled swarm job a retry resumes (retry only); the original job record stays untouched and the new job records parentJobId pointing at it
  --agent <id>          Assignment holder a port or prove run acts as (port and prove only; default the holder, a mismatch is refused)
  --identity <id>       Configured identity bound to a run: the verifier for verify (required there), the assignment holder for port, prove and promote, or a validation identity for a swarm, retry, port, prove or promote simulation; in a validation-classified workspace an owner or validation identity runs a validation-only simulation, while implementation agents, delegated operators and the owner cannot act as verifier
  --identity-credential <token>
                          Credential of the bound run identity: the assignment holder for port, prove and promote, a validation identity for a swarm, retry, port, prove or promote simulation, or the verifier for verify (also ATLAS_IDENTITY_CREDENTIAL or ATLAS_IDENTITY_CREDENTIAL_FILE; an uncredentialed prove in a validation workspace refuses a validation overlay assignment held by an unconfigured or non-validation identity)
  --credential-file <path>
                          File holding the bound run identity credential (holder for port, prove or promote, validation identity for a validation simulation, or verifier for verify)
  --suite <id>          Verifier-owned acceptance suite id a verify run executes (verify only; default: the single suite whose scope covers the item)
  --suite-version <n>   Acceptance suite version a verify run executes (verify only; default: the latest authored version)
  --test-command <part> One argv part of the test command a prove run executes directly in the porting worktree, no shell (prove only, repeatable; default: porting.authoritativeImplementation.tests.command, then legacy porting.testCommand in atlas.config.json; a part starting with dashes needs the --test-command=<part> form, and an empty part is a usage error; for node --test include --test-reporter=tap so the counts parse)
  --check-kind <kind>   Behaviour check kind a prove run records: unit, integration or manual-scenario (prove only; default: porting.checkKind in the config, else unit)
  --timeout <ms>        Runner timeout in milliseconds for a port run, test timeout for a prove run, per-case ceiling for a verify run (port, prove and verify only)
  --yes                 Start without asking
  --dry-run             Print the preflight (slices, cached, estimate) and stop; for port, print the worktree plan and write nothing; for prove, print the proving plan and write nothing; for verify, print the verification plan and write nothing; for promote, print the promotion plan and write nothing

A real swarm run records a live job with canonical per-slice state that Runs and the status tray read; Stop job in the console cancels it cooperatively, and a server restart marks an unfinished job interrupted while keeping its slice state. A retry is refused with a coded error for an active job, a succeeded or non-swarm job, a duplicate concurrent retry, or a missing build, repository or runner precondition; the console and POST /api/jobs/:id/retry expose the same retry, and a settled swarm job's result opens safely at GET /api/jobs/:id/result. In a validation-classified workspace swarm runs, retries, port, prove, promote, verify, build and sync jobs are recorded validationOnly, and job reads, results, retries and cancels see only that classification's jobs; production workspaces never see validation jobs and refuse validation identities.

An --import path is resolved against the workspace root, and its commit must
exist in that repository. Each import is merged beside the pinned extraction,
never instead of it.

The workspace is the directory atlas runs in. init writes the tracked config
atlas.config.json and registry folder registry/, and the ignored cache .atlas/.
The repository names recorded at init default to their folder names; pass
--source-name and --target-name to record different names. After init, the
names in atlas.config.json are the ones node ids and counts key by.

Exit codes: 0 success, 1 failure, 2 usage.`
}
