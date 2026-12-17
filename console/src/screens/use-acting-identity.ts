import { useEffect, useState } from 'react'
import type { ApiClient } from '../api/client.ts'
import type { ActingIdentityView } from '../api/types.ts'

export interface ActingIdentity extends ActingIdentityView {
  workspaceClassification: 'production' | 'validation'
}

/** Local-first default until the session answer arrives: the workspace owner. */
export const DEFAULT_ACTING_IDENTITY: ActingIdentity = {
  id: 'owner',
  kind: 'owner',
  validationOnly: false,
  canRatify: true,
  workspaceClassification: 'production',
}

/**
 * The actual identity the server bound to this session (D38). Gate screens
 * use its id as `by` and display it, so a delegated or validation session
 * never masquerades as the human owner. Failures keep the recorded default
 * and let the action's server refusal speak.
 */
export function useActingIdentity(api: ApiClient): ActingIdentity {
  const [identity, setIdentity] = useState<ActingIdentity>(DEFAULT_ACTING_IDENTITY)
  useEffect(() => {
    let cancelled = false
    api
      .sessionIdentity()
      .then((view) => {
        if (cancelled) return
        setIdentity({
          ...view.session.identity,
          workspaceClassification: view.session.workspaceClassification,
        })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [api])
  return identity
}

export function actingLabel(identity: ActingIdentity): string {
  if (identity.kind === 'owner') return 'owner'
  const kind =
    identity.kind === 'delegated-operator'
      ? 'delegated operator'
      : identity.kind === 'validation'
        ? 'validation identity'
        : 'agent identity'
  return `${identity.id} (${kind})`
}
