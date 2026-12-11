/**
 * The settings surface ported from v0.1.2's `settings.py`: every key it had,
 * with the same defaults and the same allowed choice values.
 */
type SettingKind = 'boolean' | 'choice' | 'text' | 'secret'

export type SettingValue = boolean | number | string

export interface SettingDefinition {
  readonly key: string
  readonly kind: SettingKind
  readonly defaultValue: SettingValue
  readonly options?: readonly (number | string)[]
  readonly secretName?: string
}

const toggle = (key: string, defaultValue: boolean): SettingDefinition => ({
  key,
  kind: 'boolean',
  defaultValue,
})

const choice = (
  key: string,
  defaultValue: number,
  options: readonly number[],
): SettingDefinition => ({ key, kind: 'choice', defaultValue, options })

export const SETTING_DEFINITIONS: readonly SettingDefinition[] = [
  toggle('mail_enabled', false),
  toggle('semantic_memory', true),
  choice('daily_cap', 3, [3, 1, 0]),
]

/**
 * The keys this build actually reads. Settings shows only these.
 */
export const SETTINGS_IN_EFFECT: ReadonlySet<string> = new Set(['mail_enabled'])
