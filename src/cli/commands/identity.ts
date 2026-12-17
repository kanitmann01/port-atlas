import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import {
  addIdentity,
  authorityScopeSchema,
  ensureIdentityStore,
  grantDelegation,
  loadIdentityStore,
  OWNER_ONLY_SCOPES,
  revokeDelegation,
  setWorkspaceClassification,
  workspaceClassificationSchema,
} from '../../core/identity/store.ts'
import { loadWorkspace } from '../../core/workspace/config.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import { requireOwnerCredential } from '../identity-credentials.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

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
  'identity-credential',
  'credential',
  'credential-file',
] as const

const CREDENTIAL_FLAGS = ['identity-credential', 'credential', 'credential-file'] as const

function allowOnly(parsed: ParsedArgs, allowed: readonly string[]): void {
  for (const name of parsed.flags.keys()) {
    if (name === 'json' || name === 'help') continue
    if (!allowed.includes(name)) {
      throw new UsageError(`Unknown flag for identity: --${name}`)
    }
  }
}

function usage(): UsageError {
  return new UsageError(
    'Usage: atlas identity list | init | add | grant | revoke | classify [options]',
    {
      why: 'the identity command names one action',
      fix: 'Run atlas identity list, init, add, grant, revoke or classify with the documented flags',
    },
  )
}

function publicStore(store: ReturnType<typeof loadIdentityStore>) {
  return {
    ...store,
    identities: store.identities.map(({ credentialHash, ...entry }) => ({
      ...entry,
      credentialConfigured: credentialHash !== undefined,
    })),
  }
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
    allowOnly(parsed, [...CREDENTIAL_FLAGS])
    const store = loadIdentityStore(registryDir)
    if (parsed.json) {
      io.stdout(JSON.stringify(publicStore(store), null, 2))
    } else {
      io.stdout(
        `workspace classification ${store.workspaceClassification}, owner identity ${store.ownerIdentityId}`,
      )
      for (const identity of store.identities) {
        io.stdout(
          `identity ${identity.id} kind ${identity.kind}${identity.displayName === undefined ? '' : ` name ${identity.displayName}`} credential ${identity.credentialHash === undefined ? 'not configured' : 'configured'}`,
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

  if (action === 'init') {
    allowOnly(parsed, [...CREDENTIAL_FLAGS])
    const ensured = ensureIdentityStore(registryDir, {
      evidence: 'atlas identity init ensured the workspace identity store',
    })
    const output = {
      ...publicStore(ensured.store),
      ...(ensured.ownerCredential === undefined
        ? {}
        : {
            ownerCredential: ensured.ownerCredential,
            identity: { id: 'owner', kind: 'owner', credential: ensured.ownerCredential },
          }),
    }
    if (parsed.json) io.stdout(JSON.stringify(output, null, 2))
    else if (ensured.ownerCredential === undefined) {
      io.stdout('identity store already has an owner credential')
    } else {
      io.stdout(
        `identity  owner credential ${ensured.ownerCredential} (shown once; pass it with --identity-credential or ATLAS_IDENTITY_CREDENTIAL)`,
      )
    }
    return EXIT_OK
  }

  if (action === 'add') {
    allowOnly(parsed, ['id', 'kind', 'name', ...CREDENTIAL_FLAGS])
    const id = stringFlag(parsed, 'id')
    const kind = stringFlag(parsed, 'kind')
    if (id === undefined || kind === undefined) {
      throw new UsageError('atlas identity add needs --id <id> and --kind <kind>', {
        why: `got --id ${id ?? '(none)'} and --kind ${kind ?? '(none)'}`,
        fix: 'Pass --id <id> --kind owner|delegated-operator|agent|validation|verifier',
      })
    }
    const parsedKind = ['owner', 'delegated-operator', 'agent', 'validation', 'verifier'].includes(
      kind,
    )
      ? (kind as 'owner' | 'delegated-operator' | 'agent' | 'validation' | 'verifier')
      : undefined
    if (parsedKind === undefined) {
      throw new UsageError(`Unknown identity kind: ${kind}`, {
        why: 'identity kinds are owner, delegated-operator, agent, validation and verifier',
        fix: 'Pass one of owner, delegated-operator, agent, validation or verifier',
      })
    }
    const { credential } = requireOwnerCredential({ registryDir, parsed, io })
    const entry = addIdentity({
      registryDir,
      credential,
      id,
      kind: parsedKind,
      ...(stringFlag(parsed, 'name') === undefined
        ? {}
        : { displayName: stringFlag(parsed, 'name') }),
    })
    const { credentialHash: _unusedHash, ...entryPublic } = entry
    const output = { ...entryPublic, credential: entry.credential }
    if (parsed.json) io.stdout(JSON.stringify(output, null, 2))
    else {
      io.stdout(
        `identity ${entry.id} added with kind ${entry.kind}; credential ${entry.credential} (shown once)`,
      )
    }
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
      ...CREDENTIAL_FLAGS,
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
      if (OWNER_ONLY_SCOPES.has(result.data)) {
        throw new UsageError(`Owner-only scope cannot be delegated: ${scope}`, {
          why: 'final owner gates (criteria approval, business exceptions, leanness waiver, scope reduction and completion) cannot be granted',
          fix: 'Grant only preparative scopes such as criteria.prepare, criteria.disposition, item.edit, board.return or proposal.review',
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
    const { credential } = requireOwnerCredential({ registryDir, parsed, io })
    const grant = grantDelegation({
      registryDir,
      credential,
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
    allowOnly(parsed, ['grant', ...CREDENTIAL_FLAGS])
    const id = stringFlag(parsed, 'grant')
    if (id === undefined) {
      throw new UsageError('atlas identity revoke needs --grant <id>', {
        why: 'no grant id was given',
        fix: 'List grants with atlas identity list, then pass --grant <id>',
      })
    }
    const { credential } = requireOwnerCredential({ registryDir, parsed, io })
    const grant = revokeDelegation(registryDir, id, credential)
    if (parsed.json) io.stdout(JSON.stringify(grant, null, 2))
    else io.stdout(`grant ${grant.id} revoked at ${grant.revokedAt ?? '(unchanged)'}`)
    return EXIT_OK
  }

  if (action === 'classify') {
    allowOnly(parsed, ['workspace', ...CREDENTIAL_FLAGS])
    const raw = stringFlag(parsed, 'workspace')
    const parsedClass = workspaceClassificationSchema.safeParse(raw)
    if (!parsedClass.success) {
      throw new UsageError(`Unknown workspace classification: ${raw ?? '(none)'}`, {
        why: 'classifications are production and validation',
        fix: 'Pass --workspace production or --workspace validation',
      })
    }
    const { credential } = requireOwnerCredential({ registryDir, parsed, io })
    const store = setWorkspaceClassification(registryDir, parsedClass.data, credential)
    if (parsed.json) io.stdout(JSON.stringify(publicStore(store), null, 2))
    else io.stdout(`workspace classified ${store.workspaceClassification}`)
    return EXIT_OK
  }

  throw new AtlasError({
    code: ATLAS_CODES.usage,
    message: `Unknown identity action: ${action}`,
    why: 'identity actions are list, init, add, grant, revoke and classify',
    fix: 'Run atlas identity list | init | add | grant | revoke | classify',
    preserved: 'nothing was changed',
  })
}

export { VALUE_FLAGS as IDENTITY_VALUE_FLAGS }
