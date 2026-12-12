---
repository: nexuus-bot
path: e2e/smoke.spec.ts
commit: 3ceb16c595926c218d3b38bf26670e78dc229801
lines: 1-8
---
import { _electron as electron, expect, test } from '@playwright/test'
import type { DeskApi } from '../src/shared/desk-api'
import { enterDesk } from './onboarding'
import { makeUserDataDir, packagedExecutablePath, removeUserDataDir } from './packaged-executable'

type RendererGlobal = typeof globalThis & { readonly desk?: DeskApi }

test('the packaged desk shell opens and switches views', async () => {
