const toggle = (key: string, defaultValue: boolean) => ({ key, kind: 'boolean', defaultValue })

export const SETTING_DEFINITIONS = [toggle('mail_enabled', false)]

export const SETTINGS_IN_EFFECT: ReadonlySet<string> = new Set([
  'mail_enabled',
  'ghost_setting',
])
