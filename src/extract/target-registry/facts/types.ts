/** The facts one export yields, one list per registry family. */

export interface ChannelFact {
  key: string
  channel: string
  file: string
  line?: number
}

export interface PreloadFact {
  method: string
  channelKey: string
  direction: 'invoke' | 'listen'
  file: string
  line?: number
}

export interface CallSiteFact {
  api: string
  method: string
  file: string
  line: number
}

export interface SettingFact {
  key: string
  kind: string
  defaultValue: string | number | boolean
  options?: (string | number)[]
  secretName?: string
  file: string
  line?: number
}

export interface InEffectFact {
  key: string
  file: string
  line?: number
}

export interface ScreenFact {
  key: string
  label: string
  hint?: string
  order: number
  file: string
  line?: number
}

export interface TableFact {
  name: string
  columns: string[]
  file: string
  line?: number
}

export interface HandlerFact {
  channelKey: string
  method: 'handle' | 'on'
  file: string
  line?: number
}

export interface PathFact {
  /** The view the predicate selects, or null for the chain's final fallback. */
  view: string | null
  predicate: string
  /** The JSX element names the selected branch renders. */
  elements: string[]
  /** The state identifier the chain tests, which must also index VIEWS. */
  identifier?: string
  file: string
  line?: number
}

export interface ComponentFact {
  name: string
  file: string
}

/** `const desk = window.desk` (api) or `const second = desk` (from). */
export interface AliasFact {
  name: string
  api?: string
  from?: string
  file: string
  line?: number
}

/** A call on a probable alias, `desk.getVersion()`, resolved by the builder. */
export interface AliasedCallFact {
  alias: string
  method: string
  file: string
  line: number
}

export interface ExposeFact {
  name: string
  file: string
  line?: number
}

export interface Facts {
  channels: ChannelFact[]
  preload: PreloadFact[]
  preloadApiNames: ExposeFact[]
  callSites: CallSiteFact[]
  settings: SettingFact[]
  settingsInEffect: InEffectFact[]
  screens: ScreenFact[]
  tables: TableFact[]
  handlers: HandlerFact[]
  paths: PathFact[]
  components: ComponentFact[]
  aliases: AliasFact[]
  aliasedCalls: AliasedCallFact[]
  /** Identifiers used to index VIEWS, i.e. the ones that select a rail view. */
  viewSelectorNames: string[]
  /** The file that declares the rail VIEWS, where the view chain lives. */
  viewsFile?: string
}
