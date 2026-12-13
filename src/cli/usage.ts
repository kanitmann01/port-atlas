import { SOURCE_REPOSITORY, TARGET_REPOSITORY } from '../shared/repos.ts'

/** The usage text `atlas` prints with no arguments, --help or a bad command. */
export function usageText(): string {
  return `atlas: knowledge graph of a source-to-target repository port

Usage:
  atlas <command> [options]

Commands:
  init    Create the workspace: registry, cache, repositories and adapters
  build   Pin, export and extract both repositories, then load the graph
  status  Show pins, live heads, counts, staleness and the last sync
  sync    Read the target repository's issues and pull requests through gh
  serve   Start the local console on 127.0.0.1 and print its URL
  run     Run a swarm task over the graph: atlas run ontology

Global options:
  --json  Print the result as JSON (every command)
  --help  Print this usage

init options:
  --source <path>        Source repository (default ../${SOURCE_REPOSITORY})
  --target <path>        Target repository (default ../${TARGET_REPOSITORY})
  --source-name <name>   Source repository name (default ${SOURCE_REPOSITORY})
  --target-name <name>   Target repository name (default ${TARGET_REPOSITORY})
  --owner <owner>        GitHub owner when a repository has no origin remote
  --substrate <name>     Substrate adapter: graphify (default) or graphify-ts
  --runner <name>        Preferred swarm runner (default hermes)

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

serve options:
  --port <n>             Bind this port instead of an ephemeral one

run options:
  --runner <name>       Runner to use, wins over detection (only opencode has an adapter)
  --concurrency <n>     How many CLIs run at once (default 2, at most 8)
  --only <slice>        Plan and run one slice: its key, its tail (Screen/main) or an alias
  --yes                 Start without asking
  --dry-run             Print the preflight (slices, cached, estimate) and stop

An --import path is resolved against the workspace root, and its commit must
exist in that repository. Each import is merged beside the pinned extraction,
never instead of it.

The workspace is the directory atlas runs in. init writes the tracked config
atlas.config.json and registry folder registry/, and the ignored cache .atlas/.
Unless renamed with --source-name and --target-name, the source repository is
named ${SOURCE_REPOSITORY} and the target ${TARGET_REPOSITORY}, whatever their
folders are called.

Exit codes: 0 success, 1 failure, 2 usage.`
}
