import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (process.env.ATLAS_QUALIFICATION_KEY_DIR === undefined) {
  const keyDir = mkdtempSync(join(tmpdir(), 'port-atlas-test-qualification-keys-'))
  process.env.ATLAS_QUALIFICATION_KEY_DIR = keyDir
  process.once('exit', () => {
    try {
      rmSync(keyDir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup of the isolated test key store.
    }
  })
}
