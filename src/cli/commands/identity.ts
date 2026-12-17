import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import {
  addIdentity,
  authorityScopeSchema,
  grantDelegation,
  loadIdentityStore,
  revokeDelegation,
  setWorkspaceClassification,
  workspaceClassificationSchema,
} from '../../core/identity/store.ts'
import { loadWorkspace } from '../../core/workspace/config.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

/**
 * Identity onboarding and delegation configuration (decision D38, issue #198):
 * - atlas identity list
 * - atlas identity add --id <id> --kind owner|delegated-operator|agent|validation [--name <name>]
 * - atlas identity grant --to <id> --scope <scope>[,<scope>...] --evidence-revision <rev>
 *       [--id <grant id>] [--valid-from <iso>] [--valid-until <iso>] [--reason <text>]
 * - atlas identity revoke --grant <id>
 * - atlas identity classify --workspace production|validation
 *
 * Every write is tracked registry state in registry/identities.json and is
 * validated by the identity store schema. Nothing here approves a gate.
 */

const VALUE_FLAGS = [
  'id',
  'kind',
  'name',
  'to',
  'scope',
  'evidence-revision',
  'valid-from',
  'valid-until',
  'reason',
  'grant',
  'workspace',
] as const

function allowOnly(parsed: ParsedArgs, allowed: readonly string[]): void {
  for (const name of parsed.flags.keys()) {
    if (name === 'json' || name === 'help') continue
    if (!allowed.includes(name)) {
      throw new UsageError(`Unknown flag for identity: --${name}`)
    }
  }
}

function usage(): UsageError {
  return new UsageError('Usage: atlas identity list | add | grant | revoke | classify [options]', {
    why: 'the identity command names one action',
    fix: 'Run atlas identity list, add, grant, revoke or classify with the documented flags',
  })
}

export async function identityCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const action = parsed.positionals[0]
  if (action === undefined || parsed.positionals.length !== 1) {
    if (action !== undefined) {
      throw new UsageError(`Unexpected argument for identity: ${parsed.positionals[1] ?? ''}`)
    }
    throw usage()
  }
  const workspace = loadWorkspace(io.cwd)
  const registryDir = workspace.registryDir

  if (action === 'list') {
    allowOnly(parsed, [])
    const store = loadIdentityStore(registryDir)
    if (parsed.json) {
      io.stdout(JSON.stringify(store, null, 2))
    } else {
      io.stdout(
        `workspace classification ${store.workspaceClassification}, owner identity ${store.ownerIdentityId}`,
      )
      for (const identity of store.identities) {
        io.stdout(
          `identity ${identity.id} kind ${identity.kind}${identity.displayName === undefined ? '' : ` name ${identity.displayName}`}`,
        )
      }
      for (const grant of store.delegations) {
        io.stdout(
          `grant ${grant.id} from ${grant.from} to ${grant.to} scopes ${grant.scopes.join(',')} valid ${grant.validFrom}${grant.validUntil === undefined ? '' : `..${grant.validUntil}`} evidence ${grant.evidenceRevision}${grant.revokedAt === undefined ? '' : ` revoked ${grant.revokedAt}`}`,
        )
      }
    }
    return EXIT_OK
  }

  if (action === 'add') {
    allowOnly(parsed, ['id', 'kind', 'name'])
    const id = stringFlag(parsed, 'id')
    const kind = stringFlag(parsed, 'kind')
    if (id === undefined || kind === undefined) {
      throw new UsageError('atlas identity add needs --id <id> and --kind <kind>', {
        why: `got --id ${id ?? '(none)'} and --kind ${kind ?? '(none)'}`,
        fix: 'Pass --id <id> --kind owner|delegated-operator|agent|validation',
      })
    }
    const parsedKind = ['owner', 'delegated-operator', 'agent', 'validation'].includes(kind)
      ? (kind as 'owner' | 'delegated-operator' | 'agent' | 'validation')
      : undefined
    if (parsedKind === undefined) {
      throw new UsageError(`Unknown identity kind: ${kind}`, {
        why: 'identity kinds are owner, delegated-operator, agent and validation',
        fix: 'Pass one of owner, delegated-operator, agent or validation',
      })
    }
    const entry = addIdentity({
      registryDir,
      id,
      kind: parsedKind,
      ...(stringFlag(parsed, 'name') === undefined
        ? {}
        : { displayName: stringFlag(parsed, 'name') }),
    })
    if (parsed.json) io.stdout(JSON.stringify(entry, null, 2))
    else io.stdout(`identity ${entry.id} added with kind ${entry.kind}`)
    return EXIT_OK
  }

  if (action === 'grant') {
    allowOnly(parsed, [
      'id',
      'to',
      'scope',
      'evidence-revision',
      'valid-from',
      'valid-until',
      'reason',
    ])
    const to = stringFlag(parsed, 'to')
    const scopeText = stringFlag(parsed, 'scope')
    const evidenceRevision = stringFlag(parsed, 'evidence-revision')
    if (to === undefined || scopeText === undefined || evidenceRevision === undefined) {
      throw new UsageError(
        'atlas identity grant needs --to <id>, --scope <scopes> and --evidence-revision <rev>',
        {
          why: 'a delegation grant names the delegate, its explicit scope and the evidence revision it rests on',
          fix: 'Pass --to <identity> --scope criteria.prepare,proposal.review --evidence-revision <rev>',
        },
      )
    }
    const scopes = scopeText
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value !== '')
    const parsedScopes = scopes.map((scope) => {
      const result = authorityScopeSchema.safeParse(scope)
      if (!result.success) {
        throw new UsageError(`Unknown authority scope: ${scope}`, {
          why: `known scopes: ${authorityScopeSchema.options.join(', ')}`,
          fix: 'Pass comma-separated scopes from the documented list',
        })
      }
      return result.data
    })
    if (parsedScopes.length === 0) {
      throw new UsageError('atlas identity grant needs at least one scope', {
        why: '--scope was empty',
        fix: 'Pass --scope with one or more comma-separated scopes',
      })
    }
    const grant = grantDelegation({
      registryDir,
      to,
      scopes: parsedScopes,
      evidenceRevision,
      ...(stringFlag(parsed, 'id') === undefined ? {} : { id: stringFlag(parsed, 'id') }),
      ...(stringFlag(parsed, 'valid-from') === undefined
        ? {}
        : { validFrom: stringFlag(parsed, 'valid-from') }),
      ...(stringFlag(parsed, 'valid-until') === undefined
        ? {}
        : { validUntil: stringFlag(parsed, 'valid-until') }),
      ...(stringFlag(parsed, 'reason') === undefined
        ? {}
        : { reason: stringFlag(parsed, 'reason') }),
    })
    if (parsed.json) io.stdout(JSON.stringify(grant, null, 2))
    else {
      io.stdout(
        `grant ${grant.id} delegated ${grant.scopes.join(',')} to ${grant.to}, evidence ${grant.evidenceRevision}`,
      )
    }
    return EXIT_OK
  }

  if (action === 'revoke') {
    allowOnly(parsed, ['grant'])
    const id = stringFlag(parsed, 'grant')
    if (id === undefined) {
      throw new UsageError('atlas identity revoke needs --grant <id>', {
        why: 'no grant id was given',
        fix: 'List grants with atlas identity list, then pass --grant <id>',
      })
    }
    const grant = revokeDelegation(registryDir, id)
    if (parsed.json) io.stdout(JSON.stringify(grant, null, 2))
    else io.stdout(`grant ${grant.id} revoked at ${grant.revokedAt ?? '(unchanged)'}`)
    return EXIT_OK
  }

  if (action === 'classify') {
    allowOnly(parsed, ['workspace'])
    const raw = stringFlag(parsed, 'workspace')
    const parsedClass = workspaceClassificationSchema.safeParse(raw)
    if (!parsedClass.success) {
      throw new UsageError(`Unknown workspace classification: ${raw ?? '(none)'}`, {
        why: 'classifications are production and validation',
        fix: 'Pass --workspace production or --workspace validation',
      })
    }
    const store = setWorkspaceClassification(registryDir, parsedClass.data)
    if (parsed.json) io.stdout(JSON.stringify(store, null, 2))
    else io.stdout(`workspace classified ${store.workspaceClassification}`)
    return EXIT_OK
  }

  throw new AtlasError({
    code: ATLAS_CODES.usage,
    message: `Unknown identity action: ${action}`,
    why: 'identity actions are list, add, grant, revoke and classify',
    fix: 'Run atlas identity list | add | grant | revoke | classify',
    preserved: 'nothing was changed',
  })
}

export { VALUE_FLAGS as IDENTITY_VALUE_FLAGS }
