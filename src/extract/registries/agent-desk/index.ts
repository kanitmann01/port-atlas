import type { Edge, Node } from '../../../shared/contracts.ts'
import type { Extractor } from '../../extractor.ts'
import { shellFacts } from './app-shell.ts'
import { loopFacts } from './loop-steps.ts'
import { screenNodes } from './navigation.ts'
import { readPythonFacts } from './python.ts'
import { actionNodes, containsEdges, rendersEdges, routeNodes, triggerEdges } from './routes.ts'
import { screenFileEdges } from './screen-files.ts'
import { registryFileEdges, registryNodes } from './settings.ts'
import { byId, sortIssues } from './support.ts'
import type { RegistryAdapterInput, RegistryAdapterResult, RegistryIssue } from './types.ts'
import { KIND, NAME, REPO } from './types.ts'
import { walkFiles } from './walk.ts'

export type { RegistryAdapterInput, RegistryAdapterResult, RegistryIssue } from './types.ts'
export { KIND, NAME, REPO } from './types.ts'

/**
 * Read the source repository's registries from a pinned export: the route table, the
 * navigation manifest, the settings registries, the registered loop steps and
 * the app shell's path predicates. Reads only under `exportDir`; a bad file
 * becomes an issue and never stops the rest of the export.
 */
export async function run(input: RegistryAdapterInput): Promise<RegistryAdapterResult> {
  const { exportDir } = input
  const repo = input.sourceName ?? REPO
  const files = walkFiles(exportDir)
  const issues: RegistryIssue[] = []
  const python = await readPythonFacts(exportDir, files)
  issues.push(...python.issues)

  const screens = screenNodes(exportDir, files, issues, repo)
  const shell = shellFacts(screens, exportDir, files, issues, repo)
  const loop = loopFacts(python.astFiles, repo)
  const baseNodes = [
    ...screens,
    ...shell.nodes,
    ...routeNodes(python.astFiles, repo),
    ...registryNodes(python.astFiles, repo),
    ...loop.nodes,
  ]
  const nodes: Node[] = [...baseNodes, ...actionNodes(baseNodes, python.handlers, repo)].sort(byId)
  const edges: Edge[] = [
    ...rendersEdges(nodes),
    ...triggerEdges(nodes),
    ...containsEdges(nodes),
    ...loop.edges,
    ...shell.edges,
    ...screenFileEdges(nodes, shell.routes, exportDir, files, issues),
    ...registryFileEdges(nodes),
  ].sort(byId)
  issues.sort(sortIssues)

  const count = (kind: string): number => nodes.filter((node) => node.kind === kind).length
  const summary: Record<string, number> = {
    routes: count('Route'),
    screens: count('Screen'),
    actions: count('Action'),
    settings: count('Setting'),
    preferences: count('Preference'),
    modules: count('Module'),
    loopSteps: count('LoopStep'),
    nodes: nodes.length,
    edges: edges.length,
    issues: issues.length,
  }

  return { nodes, edges, issues, summary }
}

/**
 * The extractor for one settings-named source repository: its nodes key by
 * that name. The build registers this so a renamed pair never depends on the
 * built-in default.
 */
export function createSourceRegistryExtractor(repository: string): Extractor {
  return {
    name: NAME,
    repo: repository,
    kind: KIND,
    run: (input) => run({ ...input, sourceName: repository }),
  }
}

/** The extractor the build registers for the built-in pair. */
export const agentDeskRegistry: Extractor = createSourceRegistryExtractor(REPO)
