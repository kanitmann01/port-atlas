import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Node } from '../../shared/contracts.ts'
import { extractStructuralCandidates } from './structural.ts'

const roots: string[] = []

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root !== undefined) rmSync(root, { recursive: true, force: true })
  }
})

function exportWithoutTree(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'atlas-structural-'))
  roots.push(root)
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, ...path.split('/'))
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return root
}

function extract(files: Record<string, string>, graphNodes?: readonly Node[]) {
  return extractStructuralCandidates({
    sourceRepo: 'gocost-web',
    sourceCommit: '0bb17eb9832e2cbfa830d82f49574fbde130f2cd',
    exportDir: exportWithoutTree(files),
    ...(graphNodes === undefined ? {} : { graphNodes }),
  })
}

function allUnitsOf(result: ReturnType<typeof extract>) {
  return [...result.candidates.flatMap((candidate) => candidate.units), ...result.supportUnits]
}

describe('structural discovery Go import selection', () => {
  it('selects Go package files by used symbols for aliased block and single imports', () => {
    const result = extract({
      'go.mod': 'module example.com/gocost\n\ngo 1.24\n',
      'internal/domain/expense/expense.go': 'package expense\n\nfunc Create() int { return 1 }\n',
      'internal/domain/expense/extra.go': 'package expense\n\nfunc Unused() int { return 1 }\n',
      'internal/platform/rates/rates.go': 'package fx\n\nfunc Convert() int { return 1 }\n',
      'internal/platform/rates/unused.go': 'package fx\n\nfunc UnusedRate() int { return 1 }\n',
      'internal/interfaces/web/handler/expense.go':
        'package handler\n\nimport (\n\texp "example.com/gocost/internal/domain/expense"\n\tf "example.com/gocost/internal/platform/rates"\n)\n\nfunc HandleExpense() int { return exp.Create() + f.Convert() }\n',
      'internal/interfaces/web/rates/rates_handler.go':
        'package rates\n\nimport r "example.com/gocost/internal/platform/rates"\n\nfunc HandleRates() int { return r.Convert() }\n',
      'internal/interfaces/web/reports/report_handler.go':
        'package reports\n\nimport "example.com/gocost/internal/platform/rates"\n\nfunc HandleReport() int { return fx.Convert() }\n',
    })
    const units = allUnitsOf(result)
    const unitFor = (file: string) => {
      const found = units.find((unit) => unit.file === file)
      if (found === undefined) throw new Error(`missing unit ${file}`)
      return found
    }
    const expenseId = 'unit:gocost-web:file:internal/domain/expense/expense.go'
    const extraId = 'unit:gocost-web:file:internal/domain/expense/extra.go'
    const ratesId = 'unit:gocost-web:file:internal/platform/rates/rates.go'
    const unusedRatesId = 'unit:gocost-web:file:internal/platform/rates/unused.go'

    const handler = unitFor('internal/interfaces/web/handler/expense.go')
    expect(handler.dependsOn).toEqual(expect.arrayContaining([expenseId, ratesId]))
    expect(handler.dependsOn).not.toContain(extraId)
    expect(handler.dependsOn).not.toContain(unusedRatesId)

    const aliasedSingle = unitFor('internal/interfaces/web/rates/rates_handler.go')
    expect(aliasedSingle.dependsOn).toContain(ratesId)
    expect(aliasedSingle.dependsOn).not.toContain(unusedRatesId)

    const unaliasedSingle = unitFor('internal/interfaces/web/reports/report_handler.go')
    expect(unaliasedSingle.dependsOn).toContain(ratesId)
    expect(unaliasedSingle.dependsOn).not.toContain(unusedRatesId)
    expect(unaliasedSingle.dependsOn).not.toContain(extraId)
  })
})

describe('structural discovery generic capability anchors', () => {
  it('discovers month and home as real capabilities instead of suppressing them as plumbing', () => {
    const result = extract({
      'go.mod': 'module example.com/gocost\n\ngo 1.24\n',
      'internal/domain/month/month.go': 'package month\n\nfunc Days() int { return 30 }\n',
      'internal/interfaces/web/handler/home.go':
        'package handler\n\nfunc Home() int { return 1 }\n',
    })
    const anchors = result.candidates.map((candidate) => candidate.anchor)
    expect(anchors).toEqual(expect.arrayContaining(['month', 'home']))
    expect(result.tierOutcomes.map((tier) => tier.outcome)).toEqual(['discovered', 'discovered'])
  })

  it('keeps transitive local dependencies of support modules through a narrow wiring rule', () => {
    const result = extract({
      'go.mod': 'module example.com/gocost\n\ngo 1.24\n',
      'internal/domain/expense/expense.go':
        'package expense\n\nimport "example.com/gocost/internal/platform/wiring"\n\nfunc Create() int { return wiring.Make() }\n',
      'internal/platform/wiring/wiring.go':
        'package wiring\n\nimport "example.com/gocost/internal/platform/rates"\n\nfunc Make() int { return helperA() + helperB() + helperC() + helperD() + rates.Value() }\n',
      'internal/platform/wiring/helper_a.go': 'package wiring\n\nfunc helperA() int { return 1 }\n',
      'internal/platform/wiring/helper_b.go': 'package wiring\n\nfunc helperB() int { return 2 }\n',
      'internal/platform/wiring/helper_c.go': 'package wiring\n\nfunc helperC() int { return 3 }\n',
      'internal/platform/wiring/helper_d.go': 'package wiring\n\nfunc helperD() int { return 4 }\n',
      'internal/platform/rates/rates.go': 'package rates\n\nfunc Value() int { return 5 }\n',
    })
    const units = allUnitsOf(result)
    const unitFor = (file: string) => {
      const found = units.find((unit) => unit.file === file)
      if (found === undefined) throw new Error(`missing unit ${file}`)
      return found
    }
    const wiringId = 'unit:gocost-web:file:internal/platform/wiring/wiring.go'
    const ratesId = 'unit:gocost-web:file:internal/platform/rates/rates.go'
    expect(unitFor('internal/domain/expense/expense.go').dependsOn).toContain(wiringId)
    const wiring = unitFor('internal/platform/wiring/wiring.go')
    expect(wiring.dependsOn).toEqual(
      expect.arrayContaining([
        ratesId,
        'unit:gocost-web:file:internal/platform/wiring/helper_a.go',
      ]),
    )
    expect(
      result.supportUnits.some((unit) => unit.file === 'internal/platform/rates/rates.go'),
    ).toBe(true)
  })
})

describe('structural discovery node provenance', () => {
  it('falls back to the file Module node when no File node is present', () => {
    const moduleId = 'gocost-web:Module/src/expenses/routes.ts'
    const moduleNode = {
      id: moduleId,
      repo: 'gocost-web',
      kind: 'Module',
      label: 'routes',
      file: 'src/expenses/routes.ts',
      props: {},
      provenance: { source: 'test' },
      extractor: 'test',
    } as unknown as Node
    const result = extract(
      {
        'src/expenses/routes.ts':
          "router.get('/expenses', listExpenses)\nexport function listExpenses() { return [] }\n",
      },
      [moduleNode],
    )
    const unit = result.candidates
      .flatMap((candidate) => candidate.units)
      .find((entry) => entry.file === 'src/expenses/routes.ts')
    expect(unit).toBeDefined()
    expect(unit?.nodeId).toBe(moduleId)
    expect(unit?.provenance.evidence.some((entry) => entry.nodeId === moduleId)).toBe(true)
  })
})

describe('structural discovery Go grouped declarations', () => {
  it('does not treat grouped struct fields as package symbols or add a false cycle', () => {
    const result = extract({
      'go.mod': 'module example.com/app\n\ngo 1.24\n',
      'internal/domain/expense/expense.go':
        'package expense\n\nimport fx "example.com/app/internal/domain/money"\n\nfunc Spend() int { return fx.Convert() }\n',
      'internal/domain/money/a.go': 'package money\n\nfunc Convert() int { return 1 }\n',
      'internal/domain/money/b.go':
        'package money\n\ntype (\n\tOther struct {\n\t\tConvert int\n\t}\n)\n',
    })
    const units = allUnitsOf(result)
    const unitFor = (file: string) => {
      const found = units.find((unit) => unit.file === file)
      if (found === undefined) throw new Error(`missing unit ${file}`)
      return found
    }
    const expense = unitFor('internal/domain/expense/expense.go')
    const aId = 'unit:gocost-web:file:internal/domain/money/a.go'
    const bId = 'unit:gocost-web:file:internal/domain/money/b.go'
    expect(expense.dependsOn).toContain(aId)
    expect(expense.dependsOn).not.toContain(bId)
    expect(unitFor('internal/domain/money/a.go').dependsOn).not.toContain(bId)
  })
})
