import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  absorptionDraftSchema,
  assessRegistryAbsorption,
  disposeAbsorbedItem,
  recordAbsorption,
} from '../../core/absorption/store.ts'
import { confirmItemDone } from '../../core/board/store.ts'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { GraphStore } from '../../core/graph/store.ts'
import { proofDigest } from '../../core/proof/digest.ts'
import { deriveMigrationUnit, loadSelectionGraph } from '../../core/registry/derive-units.ts'
import {
  editItemFields,
  recordItemSkip,
  setItemWho,
  whoRepositoryLabel,
} from '../../core/registry/item-writes.ts'
import { findPortItem } from '../../core/registry/items.ts'
import { DB_FILE, loadWorkspace, repositoryByRole } from '../../core/workspace/config.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import { authenticateCliIdentity } from '../identity-credentials.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

/**
 * The item work-queue seam (ticket #16): `atlas item skip|who|edit` and the
 * proof-gated `confirm-done`, plus `atlas item select` (ticket #146), which
 * derives a migration unit from an owner selection. A skip without a decision reference is refused
 * by the core writer and writes nothing; a confirm-done whose proof digest
 * no longer matches the stored proof is refused stale, also writing nothing.
 * There is no status-override action on this seam or anywhere else.
 */
/**
 * `atlas item select --node <id> [--node <id>...] [--feature <id>...]`:
 * derive the migration unit for an owner selection (ticket #146) from the
 * current build, or print the per-file candidates when the selection spans
 * several files. Writes at most one item; refusals write nothing.
 */
async function selectCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  for (const name of parsed.flags.keys()) {
    if (name === 'json' || name === 'help' || name === 'node' || name === 'feature') continue
    throw new UsageError(`Unknown flag for item select: --${name}`)
  }
  const nodeIds = parsed.repeated.get('node') ?? []
  const featureIds = parsed.repeated.get('feature') ?? []
  if (nodeIds.length === 0 && featureIds.length === 0) {
    throw new UsageError('Usage: atlas item select --node <node id> [--feature <feature id>]', {
      why: 'a selection needs at least one --node or --feature',
      fix: 'Run atlas item select --node <node id>, or see atlas --help',
    })
  }
  const workspace = loadWorkspace(io.cwd)
  const sourceRepo = repositoryByRole(workspace.config, 'source').name
  const dbPath = join(workspace.cacheDir, DB_FILE)
  const store = existsSync(dbPath) ? new GraphStore(dbPath) : null
  let result: ReturnType<typeof deriveMigrationUnit>
  try {
    if (store === null || store.currentBuild() === null) {
      throw new AtlasError({
        code: ATLAS_CODES.noBuild,
        message: 'No graph build to derive a migration unit from',
        why: 'There is no current graph build, so there are no source nodes to select from',
        fix: 'Build the graph first, then select what moves',
        preserved: 'nothing was changed: no item was written',
      })
    }
    const graph = loadSelectionGraph(store, {
      registryDir: workspace.registryDir,
      sourceRepo,
      selectedNodeIds: nodeIds,
      featureIds,
    })
    result = deriveMigrationUnit({
      registryDir: workspace.registryDir,
      sourceRepo,
      nodes: graph.nodes,
      edges: graph.edges,
      selectedNodeIds: nodeIds,
      featureIds,
    })
  } finally {
    store?.close()
  }
  if (parsed.json) {
    io.stdout(JSON.stringify({ action: 'select', ...result }, null, 2))
  } else if (result.kind === 'unit') {
    io.stdout(
      `item ${result.itemId} unit ${result.unitKey} (${result.sourceNodeIds.length} source nodes)`,
    )
  } else {
    for (const unit of result.units) {
      io.stdout(`candidate ${unit.unitKey} ${unit.file} ${unit.nodeCount}`)
    }
  }
  return EXIT_OK
}

export async function itemCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const action = parsed.positionals[0]
  if (action === 'select') {
    if (parsed.positionals.length !== 1) {
      throw new UsageError('Usage: atlas item select --node <node id> [--feature <feature id>]', {
        why: 'the select action names no item id',
        fix: 'Run atlas item select --node <node id>, or see atlas --help',
      })
    }
    return await selectCommand(parsed, io)
  }
  const itemId = parsed.positionals[1]
  if (
    action === undefined ||
    itemId === undefined ||
    parsed.positionals.length !== 2 ||
    (action !== 'skip' &&
      action !== 'who' &&
      action !== 'edit' &&
      action !== 'confirm-done' &&
      action !== 'absorb' &&
      action !== 'dispose-absorbed')
  ) {
    throw new UsageError(
      'Usage: atlas item skip|who|edit|confirm-done|absorb|dispose-absorbed <item id> [options], or atlas item select --node <node id>',
      {
        why: 'the item command names one action and one item id',
        fix: 'Run atlas item skip F-001 --decision <ref> --by <actor>, or see atlas --help',
      },
    )
  }
  for (const name of parsed.flags.keys()) {
    if (name === 'json' || name === 'help') continue
    if (
      ![
        'by',
        'identity',
        'identity-credential',
        'credential',
        'credential-file',
        'decision',
        'who',
        'title',
        'area',
        'proof-digest',
        'absorbing',
        'file',
        'replace',
      ].includes(name)
    ) {
      throw new UsageError(`Unknown flag for item: --${name}`)
    }
  }
  const workspace = loadWorkspace(io.cwd)
  const registryDir = workspace.registryDir
  const identity = authenticateCliIdentity({ registryDir, parsed, io })
  const by = stringFlag(parsed, 'by') ?? (identity.kind === 'owner' ? 'cli' : identity.id)
  const item = findPortItem(registryDir, itemId)
  if (item === null) {
    throw new AtlasError({
      code: ATLAS_CODES.itemUnknown,
      message: `No port item ${itemId}`,
      why: `No file under the registry items folder carries the id ${itemId}`,
      fix: 'Read the item ids from the registry items folder, then retry',
      preserved: 'nothing was changed',
    })
  }

  if (action === 'skip') {
    const saved = recordItemSkip({
      registryDir,
      itemId,
      decisionRef: stringFlag(parsed, 'decision') ?? '',
      by,
      identity,
    })
    if (parsed.json) {
      io.stdout(JSON.stringify({ itemId, action, decisionRefs: saved.decisionRefs ?? [] }, null, 2))
    } else {
      io.stdout(`item ${itemId} skipped by decision ${stringFlag(parsed, 'decision') ?? ''}`)
    }
    return EXIT_OK
  }
  if (action === 'who') {
    const who = stringFlag(parsed, 'who')
    if (who !== 'owner' && who !== 'agent') {
      throw new AtlasError({
        code: ATLAS_CODES.itemWhoInvalid,
        message: `Who for ${itemId} must be owner or agent`,
        why: 'atlas item who needs --who owner or --who agent',
        fix: 'Pass --who owner or --who agent, then retry',
        preserved: 'the item is unchanged',
      })
    }
    const saved = setItemWho({ registryDir, itemId, who, by, identity })
    const label = whoRepositoryLabel(saved.who ?? who)
    if (parsed.json) {
      io.stdout(
        JSON.stringify(
          {
            itemId,
            action,
            who: saved.who ?? null,
            labelOffer: {
              label,
              applied: false,
              note: 'Repository label apply is not available in this build; apply the label on the linked ticket in GitHub.',
            },
          },
          null,
          2,
        ),
      )
    } else {
      io.stdout(
        `item ${itemId} who set to ${saved.who ?? who}; offer to apply repository label ${label} (label apply is not available in this build)`,
      )
    }
    return EXIT_OK
  }
  if (action === 'edit') {
    const whoRaw = stringFlag(parsed, 'who')
    const who = whoRaw === 'owner' || whoRaw === 'agent' ? whoRaw : undefined
    if (whoRaw !== undefined && who === undefined) {
      throw new AtlasError({
        code: ATLAS_CODES.itemWhoInvalid,
        message: `Who for ${itemId} must be owner or agent`,
        why: 'atlas item edit needs --who owner or --who agent when who is given',
        fix: 'Pass --who owner or --who agent, then retry',
        preserved: 'the item is unchanged',
      })
    }
    const saved = editItemFields({
      registryDir,
      itemId,
      by,
      identity,
      title: stringFlag(parsed, 'title'),
      area: stringFlag(parsed, 'area'),
      who,
    })
    if (parsed.json) {
      io.stdout(
        JSON.stringify(
          { itemId, action, title: saved.title, area: saved.area, who: saved.who ?? null },
          null,
          2,
        ),
      )
    } else {
      io.stdout(`item ${itemId} edited: ${saved.title} (${saved.area})`)
    }
    return EXIT_OK
  }
  if (action === 'absorb') {
    const absorbingItemId = stringFlag(parsed, 'absorbing')
    const filePath = stringFlag(parsed, 'file')
    if (absorbingItemId === undefined || filePath === undefined) {
      throw new UsageError(
        'Usage: atlas item absorb <item id> --absorbing <item id> --file <absorption json> --decision <ref> [--replace]',
        {
          why: 'recording absorption needs the absorbing item id and the criterion-level mapping file',
          fix: 'Pass --absorbing <item id> --file <path> --decision <ref>, then retry',
        },
      )
    }
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(resolve(io.cwd, filePath), 'utf8'))
    } catch (error) {
      throw new AtlasError({
        code: ATLAS_CODES.absorptionInvalid,
        message: `The absorption mapping file could not be read as JSON`,
        why: `${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        fix: 'Write a JSON file carrying targetRevision, proofDigest and criteria mappings, then retry',
        preserved: 'nothing was changed: no absorption record was written',
      })
    }
    const draft = absorptionDraftSchema.safeParse(raw)
    if (!draft.success) {
      throw new AtlasError({
        code: ATLAS_CODES.absorptionInvalid,
        message: `The absorption mapping file is not valid`,
        why: draft.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; '),
        fix: 'The file must carry targetRevision, proofDigest and criteria mappings with checkNames and evidence',
        preserved: 'nothing was changed: no absorption record was written',
      })
    }
    const saved = recordAbsorption({
      registryDir,
      itemId,
      absorbingItemId,
      targetRevision: draft.data.targetRevision,
      proofDigest: draft.data.proofDigest,
      criteria: draft.data.criteria,
      decisionRef: stringFlag(parsed, 'decision') ?? '',
      ...(parsed.flags.get('replace') === true ? { replace: true } : {}),
      by,
      identity,
    })
    if (parsed.json) {
      io.stdout(
        JSON.stringify(
          {
            itemId,
            action,
            absorbedBy: saved.absorbedBy ?? null,
            absorption: assessRegistryAbsorption(registryDir, itemId),
          },
          null,
          2,
        ),
      )
    } else {
      const absorption = assessRegistryAbsorption(registryDir, itemId)
      io.stdout(
        `item ${itemId} absorbed by ${absorbingItemId}: ${absorption?.coveredCount ?? 0} criterion/criteria covered, ${absorption?.unresolvedCount ?? 0} unresolved${absorption?.complete ? ', coverage complete' : ', coverage incomplete'}`,
      )
    }
    return EXIT_OK
  }
  if (action === 'dispose-absorbed') {
    const saved = disposeAbsorbedItem({
      registryDir,
      itemId,
      decisionRef: stringFlag(parsed, 'decision') ?? '',
      by,
      identity,
    })
    if (parsed.json) {
      io.stdout(
        JSON.stringify(
          {
            itemId,
            action,
            absorbedBy: saved.absorbedBy ?? null,
            absorption: assessRegistryAbsorption(registryDir, itemId),
          },
          null,
          2,
        ),
      )
    } else {
      const decision = saved.absorbedBy?.disposition?.decisionRef ?? ''
      io.stdout(
        `item ${itemId} disposed under absorption by ${saved.absorbedBy?.itemId ?? ''} by decision ${decision}`,
      )
    }
    return EXIT_OK
  }
  // confirm-done: the proof-gated confirmation, digest-guarded (ticket #16).
  const expected = stringFlag(parsed, 'proof-digest') ?? ''
  const current = item.proof === undefined ? null : proofDigest(item.proof)
  if (current === null || current !== expected) {
    const revision = item.criteria?.revision ?? 0
    throw new AtlasError({
      code: ATLAS_CODES.boardStaleProofDigest,
      message:
        `The proof for ${itemId} changed since it was read: acted on digest ${expected || '(none given)'}, ` +
        `current digest ${current ?? '(no proof recorded)'}, criteria revision ${revision}`,
      why: `the stored proof digest is ${current ?? '(no proof recorded)'} at criteria revision ${revision}, so the proof this action was based on is stale`,
      fix: `Re-read item ${itemId} for its current proof and digest at criteria revision ${revision}, then retry the gate action`,
      preserved: 'the newer proof record is unchanged, with no confirmation written',
    })
  }
  const saved = confirmItemDone({ registryDir, itemId, by, identity })
  if (parsed.json) {
    io.stdout(
      JSON.stringify(
        { itemId, action, ownerConfirmation: saved.proof?.ownerConfirmation ?? null },
        null,
        2,
      ),
    )
  } else {
    io.stdout(`item ${itemId} confirmed done by ${by}`)
  }
  return EXIT_OK
}
