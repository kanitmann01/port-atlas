import { confirmItemDone } from '../../core/board/store.ts'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { proofDigest } from '../../core/proof/digest.ts'
import {
  editItemFields,
  recordItemSkip,
  setItemWho,
  whoRepositoryLabel,
} from '../../core/registry/item-writes.ts'
import { findPortItem } from '../../core/registry/items.ts'
import { loadWorkspace } from '../../core/workspace/config.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

/**
 * The item work-queue seam (ticket #16): `atlas item skip|who|edit` and the
 * proof-gated `confirm-done`. A skip without a decision reference is refused
 * by the core writer and writes nothing; a confirm-done whose proof digest
 * no longer matches the stored proof is refused stale, also writing nothing.
 * There is no status-override action on this seam or anywhere else.
 */
export async function itemCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const action = parsed.positionals[0]
  const itemId = parsed.positionals[1]
  if (
    action === undefined ||
    itemId === undefined ||
    parsed.positionals.length !== 2 ||
    (action !== 'skip' && action !== 'who' && action !== 'edit' && action !== 'confirm-done')
  ) {
    throw new UsageError('Usage: atlas item skip|who|edit|confirm-done <item id> [options]', {
      why: 'the item command names one action and one item id',
      fix: 'Run atlas item skip F-001 --decision <ref> --by <actor>, or see atlas --help',
    })
  }
  for (const name of parsed.flags.keys()) {
    if (name === 'json' || name === 'help') continue
    if (!['by', 'decision', 'who', 'title', 'area', 'proof-digest'].includes(name)) {
      throw new UsageError(`Unknown flag for item: --${name}`)
    }
  }
  const workspace = loadWorkspace(io.cwd)
  const registryDir = workspace.registryDir
  const by = stringFlag(parsed, 'by') ?? 'cli'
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
    const saved = setItemWho({ registryDir, itemId, who, by })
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
  const saved = confirmItemDone({ registryDir, itemId, by })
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
