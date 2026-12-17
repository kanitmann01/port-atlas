// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  addIdentity,
  grantDelegation,
  setWorkspaceClassification,
} from '../../src/core/identity/store.ts'
import { savePortItem } from '../../src/core/registry/items.ts'
import type { Workspace } from '../../src/core/workspace/config.ts'
import { ProofDetailScreen } from './screens/ProofDetailScreen.tsx'
import { bootConsole, type ConsoleFixture } from './test/harness.tsx'

afterEach(cleanup)

const ISO = '2026-12-13T00:00:00.000Z'

interface Seeded {
  delegateCredential: string
  validatorCredential: string
}

function seed(workspace: Workspace, ownerCredential: string): Seeded {
  const delegateCredential = addIdentity({
    registryDir: workspace.registryDir,
    credential: ownerCredential,
    id: 'delegate-dana',
    kind: 'delegated-operator',
  }).credential
  const validatorCredential = addIdentity({
    registryDir: workspace.registryDir,
    credential: ownerCredential,
    id: 'validator',
    kind: 'validation',
  }).credential
  grantDelegation({
    registryDir: workspace.registryDir,
    credential: ownerCredential,
    to: 'delegate-dana',
    scopes: ['criteria.prepare', 'proposal.review'],
    evidenceRevision: 'criteria:1',
  })
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Zoom',
    area: 'Canvas',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
    criteria: {
      revision: 1,
      entries: [
        {
          id: 'zoom-follows-pointer',
          tier: 'tier2',
          currentBehaviour: 'Zoom centres on the canvas centre',
          expectedBehaviour: 'Zoom centres on the pointer',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
      advisorNotes: [],
      approval: {
        revision: 1,
        by: 'owner',
        at: ISO,
        gateRecord: {
          identityId: 'owner',
          identityKind: 'owner',
          at: ISO,
          decision: 'criteria approved',
          criteriaRevision: 1,
          workspaceClassification: 'production',
        },
      },
    },
  })
  return { delegateCredential, validatorCredential }
}

function seedConsole(fixture: ConsoleFixture): Seeded {
  if (fixture.ownerCredential === undefined) throw new Error('missing owner credential')
  return seed(fixture.workspace, fixture.ownerCredential)
}

describe('console acting identity and historical annotations', () => {
  it('reports the session identity and switches only with the identity credential', async () => {
    const fixture = await bootConsole()
    const seeded = seedConsole(fixture)
    try {
      const owner = await fixture.api.sessionIdentity()
      expect(owner.session).toMatchObject({
        identity: { id: 'owner', kind: 'owner', canRatify: true },
        workspaceClassification: 'production',
      })
      await expect(fixture.api.setSessionIdentity('delegate-dana', 'wrong')).rejects.toMatchObject({
        code: 'ATLAS_IDENTITY_CREDENTIAL_INVALID',
        status: 403,
      })
      const switched = await fixture.api.setSessionIdentity(
        'delegate-dana',
        seeded.delegateCredential,
      )
      expect(switched.session.identity).toMatchObject({
        id: 'delegate-dana',
        kind: 'delegated-operator',
        canRatify: false,
      })
      await expect(
        fixture.api.setSessionIdentity('owner', seeded.delegateCredential),
      ).rejects.toMatchObject({ code: 'ATLAS_IDENTITY_CREDENTIAL_INVALID', status: 403 })
      await expect(
        fixture.api.setSessionIdentity('validator', seeded.validatorCredential),
      ).rejects.toMatchObject({
        code: 'ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED',
        status: 403,
      })
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('displays the acting delegated identity and stored gate records instead of masquerading as owner', async () => {
    const fixture = await bootConsole()
    const seeded = seedConsole(fixture)
    try {
      await fixture.api.setSessionIdentity('delegate-dana', seeded.delegateCredential)
      render(<ProofDetailScreen api={fixture.api} itemId="F-001" onBack={() => {}} />)
      expect(
        await screen.findAllByText(/Acting as delegate-dana \(delegated operator\)/),
      ).toBeTruthy()
      expect(screen.queryByText(/Acting as owner, the single-owner console identity/)).toBeNull()
      expect(
        screen.getAllByText(/Stored gate record: recorded by owner \(owner\)/).length,
      ).toBeGreaterThan(0)
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('surfaces non-destructive historical proxy annotations through the events client', async () => {
    const fixture = await bootConsole({
      afterBuild: (workspace) => {
        writeFileSync(
          join(workspace.registryDir, 'events.jsonl'),
          `${JSON.stringify({
            kind: 'criteria.approved',
            subjectId: 'F-001',
            actor: 'owner',
            time: ISO,
            after: { revision: 1, by: 'mig2-operator-proxy', at: ISO },
          })}\n`,
        )
      },
    })
    try {
      const page = await fixture.api.events(10)
      expect(page.events[0]?.annotations?.[0]).toMatchObject({
        kind: 'proxy-action',
        derived: true,
      })
      expect(page.events[0]?.annotations?.[0]?.message).toContain('not human owner ratification')
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows validation-only labeling and stored validation attribution in a validation workspace', async () => {
    const fixture = await bootConsole()
    const seeded = seedConsole(fixture)
    try {
      setWorkspaceClassification(
        fixture.workspace.registryDir,
        'validation',
        fixture.ownerCredential ?? '',
        { evidence: 'console validation replay' },
      )
      await fixture.api.setSessionIdentity('validator', seeded.validatorCredential)
      render(<ProofDetailScreen api={fixture.api} itemId="F-001" onBack={() => {}} />)
      expect(
        await screen.findAllByText(/Acting as validator \(validation identity\), validation-only/),
      ).toBeTruthy()
    } finally {
      fixture.cleanup()
    }
  }, 60000)
})
