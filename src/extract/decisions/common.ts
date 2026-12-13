import { readFileSync } from 'node:fs'
import type { Edge, Node } from '../../shared/contracts.ts'
import { TARGET_REPOSITORY } from '../../shared/repos.ts'
import type { ExtractorIssue } from '../extractor.ts'

/** `extractor` recorded on every node this module emits. */
export const DECISIONS_EXTRACTOR = 'decisions'

export const DECISIONS_DOC = 'docs/engagement/decisions.md'
export const EXCEPTIONS_DOC = 'docs/engagement/face-port-exceptions.md'

/** A Doc node for a document the parser read, cited at its first line. */
export function docNode(
  path: string,
  label: string,
  role: string,
  repository: string = TARGET_REPOSITORY,
): Node {
  return {
    id: `${repository}:Doc/${path}`,
    repo: repository,
    kind: 'Doc',
    label,
    file: path,
    line: 1,
    props: { role },
    provenance: 'parsed',
    extractor: DECISIONS_EXTRACTOR,
  }
}

/** `documented_in` from each decision to the document that records it. */
export function documentedInEdges(
  decisions: readonly Node[],
  docPath: string,
  repository: string = TARGET_REPOSITORY,
): Edge[] {
  const docId = `${repository}:Doc/${docPath}`
  return decisions.map((decision) => ({
    id: `documented_in|${decision.id}|${docId}`,
    source: decision.id,
    target: docId,
    relation: 'documented_in',
    props: { citation: `${docPath}:${decision.line ?? 1}` },
    provenance: 'parsed',
  }))
}

/** The document's text, or an issue when it cannot be read. */
export function readDocument(
  exportDir: string,
  path: string,
  label: string,
  issues: ExtractorIssue[],
): string | null {
  try {
    return readFileSync(joinPath(exportDir, path), 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    issues.push({
      path,
      message:
        code === 'ENOENT'
          ? `${label} not found in the export`
          : `Could not read ${label} from the export`,
    })
    return null
  }
}

function joinPath(root: string, relative: string): string {
  return `${root.replace(/[\\/]+$/, '')}/${relative}`
}
