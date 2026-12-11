import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ATLAS_CODES } from '../errors.ts'
import { ontologyPath, ontologySchema, readOntology, writeOntology } from './ontology.ts'

const TIME = '2026-12-11T12:00:00.000Z'

const ONTOLOGY = {
  schemaVersion: 1 as const,
  version: 1,
  types: [
    { name: 'Screen', definition: 'A product surface' },
    { name: 'Panel', definition: 'A region inside a screen' },
  ],
  relations: [
    { name: 'renders', definition: 'A screen draws a panel', from: ['Screen'], to: ['Panel'] },
  ],
  approval: { by: 'owner', at: TIME },
}

function registryDir(): string {
  return mkdtempSync(join(tmpdir(), 'atlas-registry-'))
}

function caught(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw')
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return entry.isFile() ? [full] : []
  })
}

/** True when any import, dynamic import or re-export specifier reaches the ontology module. */
function importsOntology(file: string, text: string): boolean {
  const target = resolve(process.cwd(), 'src', 'core', 'registry', 'ontology.ts')
  const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)]
  return specifiers.some((match) => {
    const specifier = match[1]
    if (specifier === undefined || !specifier.startsWith('.')) return false
    const resolved = resolve(dirname(file), specifier)
    return resolved === target || `${resolved}.ts` === target
  })
}

describe('the approved ontology file', () => {
  it('writes and reads one approved ontology with sorted keys', () => {
    const dir = registryDir()
    expect(readOntology(dir)).toBeNull()

    const path = writeOntology(dir, ONTOLOGY)

    expect(path).toBe(ontologyPath(dir))
    expect(readOntology(dir)).toEqual(ONTOLOGY)
    const text = readFileSync(path, 'utf8')
    const printed = JSON.parse(text) as Record<string, unknown>
    expect(Object.keys(printed)).toEqual([...Object.keys(printed)].sort())
    expect(text.endsWith('\n')).toBe(true)
    // The temporary file is renamed away, never left beside the ontology.
    expect(readdirSync(dir)).toEqual(['ontology.json'])
  })

  it('refuses to replace an approved ontology, byte for byte', () => {
    const dir = registryDir()
    const path = writeOntology(dir, ONTOLOGY)
    const before = readFileSync(path, 'utf8')

    const error = caught(() => writeOntology(dir, { ...ONTOLOGY, version: 2 }))

    expect(error).toMatchObject({ code: ATLAS_CODES.ontologyApproved })
    expect((error as { preserved?: string }).preserved).toContain('unchanged')
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('refuses a malformed file and an ontology that defines a type twice', () => {
    const dir = registryDir()
    writeFileSync(ontologyPath(dir), '{"version":1}\n')
    expect(caught(() => readOntology(dir))).toMatchObject({
      code: ATLAS_CODES.ontologyInvalid,
    })
    const twice = [ONTOLOGY.types[0], ONTOLOGY.types[0]]
    expect(ontologySchema.safeParse({ ...ONTOLOGY, types: twice }).success).toBe(false)
    expect(
      ontologySchema.safeParse({
        ...ONTOLOGY,
        relations: [ONTOLOGY.relations[0], ONTOLOGY.relations[0]],
      }).success,
    ).toBe(false)
  })

  it('guards registry/ontology.json: one writer, reached only from Review, by any name', () => {
    const root = join(process.cwd(), 'src')
    const files = sourceFiles(root).filter(
      (file) =>
        file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.endsWith('.test-utils.ts'),
    )
    const relativePath = (file: string): string => relative(root, file).split(sep).join('/')
    const named = (pattern: RegExp): string[] =>
      files
        .filter((file) => pattern.test(readFileSync(file, 'utf8')))
        .map(relativePath)
        .sort()

    // Only the owner module names the file; a rebuild cannot reach it.
    expect(named(/ONTOLOGY_FILE|ontology\.json/)).toEqual(['core/registry/ontology.ts'])
    // Every export of the ontology module, by use rather than by the writer's
    // name: a second writer needs one of these, so it cannot slip past.
    expect(named(/\bontologySchema\b/)).toEqual(['core/registry/ontology.ts'])
    expect(named(/\bontologyPath\b/)).toEqual([
      'core/registry/ontology.ts',
      'core/review/decide.ts',
    ])
    expect(named(/\breadOntology\b/)).toEqual([
      'core/registry/ontology.ts',
      'core/review/decide.ts',
    ])
    expect(named(/\bwriteOntology\b/)).toEqual([
      'core/registry/ontology.ts',
      'core/review/decide.ts',
    ])
    expect(named(/\bOntology\b/)).toEqual(['core/registry/ontology.ts', 'core/review/decide.ts'])

    // A barrel or re-export cannot hand the module out either: resolve every
    // import specifier and allow the ontology module only from Review.
    const reaches = files
      .filter((file) => importsOntology(file, readFileSync(file, 'utf8')))
      .map(relativePath)
      .sort()
    expect(reaches).toEqual(['core/review/decide.ts'])
  })
})
