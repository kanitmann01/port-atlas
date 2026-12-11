import traverse from '@babel/traverse'
import type { TargetRegistryIssue } from '../types.ts'
import { aliasVisitor, callSiteVisitor } from './calls.ts'
import { channelVisitor } from './channels.ts'
import { componentVisitor } from './components.ts'
import { parseExport, type SourceFile } from './files.ts'
import { handlerVisitor } from './handlers.ts'
import { preloadVisitor } from './preload.ts'
import { settingsVisitor } from './settings.ts'
import { tableVisitor } from './tables.ts'
import type { Facts } from './types.ts'
import { viewPathVisitor, viewsVisitor } from './views.ts'

function emptyFacts(): Facts {
  return {
    channels: [],
    preload: [],
    preloadApiNames: [],
    callSites: [],
    settings: [],
    settingsInEffect: [],
    screens: [],
    tables: [],
    handlers: [],
    paths: [],
    components: [],
    aliases: [],
    aliasedCalls: [],
    viewSelectorNames: [],
  }
}

/** One file's visitors, in the order they read the registries. */
function readSource(facts: Facts, source: SourceFile, issues: TargetRegistryIssue[]): void {
  traverse(source.ast, componentVisitor(facts, source))
  traverse(source.ast, channelVisitor(facts, source, issues))
  traverse(source.ast, settingsVisitor(facts, source))
  traverse(source.ast, viewsVisitor(facts, source))
  traverse(source.ast, preloadVisitor(facts, source))
  traverse(source.ast, tableVisitor(facts, source))
  traverse(source.ast, handlerVisitor(facts, source))
  traverse(source.ast, aliasVisitor(facts, source))
  traverse(source.ast, callSiteVisitor(facts, source))
  traverse(source.ast, viewPathVisitor(facts, source))
}

/** Walk the export once and gather every registry fact, recording unreadable files. */
export function collect(exportDir: string, issues: TargetRegistryIssue[]): { facts: Facts } {
  const facts = emptyFacts()
  for (const source of parseExport(exportDir, issues)) readSource(facts, source, issues)
  return { facts }
}
