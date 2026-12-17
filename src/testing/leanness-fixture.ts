import type { NormalizedLeanness } from '../shared/contracts.ts'

/** A complete, valid normalized leanness record for seam and schema tests. */
export function normalizedLeannessFixture(): NormalizedLeanness {
  const hash = 'a'.repeat(64)
  return {
    version: 1,
    snapshot: { baseCommit: 'base1', headCommit: 'head1', treeHash: hash },
    finalTree: {
      authoredImplementation: { files: 2, lines: 10 },
      generatedArtifacts: { files: 1, lines: 4 },
      tests: { files: 1, lines: 2 },
      documentation: { files: 1, lines: 1 },
      configuration: { files: 1, lines: 1 },
      duplicateImplementations: { files: 1, lines: 3 },
      other: { files: 0, lines: 0 },
    },
    diffChurn: {
      authoredImplementation: { added: 9, deleted: 1 },
      generatedArtifacts: { added: 4, deleted: 0 },
      tests: { added: 2, deleted: 0 },
      documentation: { added: 1, deleted: 0 },
      configuration: { added: 1, deleted: 0 },
      duplicateImplementations: { added: 3, deleted: 0 },
      other: { added: 0, deleted: 0 },
      total: { added: 20, deleted: 1 },
    },
    productionOverhead: {
      duplicateImplementations: [
        {
          path: 'src/twin.js',
          duplicateOf: 'src/twin.ts',
          reason: 'runtime-twin',
          lines: 3,
        },
      ],
      duplicateImplementationLines: 3,
    },
    helpers: {
      singleUse: ['zoom-helper'],
      unused: ['unused-helper'],
      duplicateDeclarations: [{ name: 'dup', paths: ['src/a.ts', 'src/b.ts'] }],
      duplicateExports: [],
    },
    compatibilitySurface: {
      requiredPublicApi: [
        {
          kind: 'alias',
          name: 'keepAlias',
          file: 'src/surface.ts',
          target: 'greet',
          required: true,
          declaration: 'compatibility.requiredPublicApi name:keepAlias',
        },
      ],
      unnecessary: [
        {
          kind: 'wrapper',
          name: 'wrapGreet',
          file: 'src/surface.ts',
          target: 'greet',
          required: false,
        },
      ],
      aliases: [
        {
          kind: 'alias',
          name: 'keepAlias',
          file: 'src/surface.ts',
          target: 'greet',
          required: true,
          declaration: 'compatibility.requiredPublicApi name:keepAlias',
        },
      ],
      wrappers: [
        {
          kind: 'wrapper',
          name: 'wrapGreet',
          file: 'src/surface.ts',
          target: 'greet',
          required: false,
        },
      ],
      duplicatedConstructors: [],
      unusedPlaceholders: [],
    },
  }
}
