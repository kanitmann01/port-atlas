// @vitest-environment jsdom
import { expect, it } from 'vitest'

/**
 * A console test runs under jsdom, where the global URL resolves relative
 * paths against the document base (http://localhost), not the module's file
 * URL. Loading the adapter must therefore do no path resolution at all.
 */
it('loads under jsdom without resolving the AST script path', async () => {
  const adapter = await import('./index.ts')

  expect(typeof adapter.run).toBe('function')
  expect(adapter.createSourceRegistryExtractor('agent-desk').repo).toBe('agent-desk')
})
