export const SETTING_DEFINITIONS = [
  { key: 'object_form', kind: 'text', defaultValue: 'plain', options: ['a', 'b'], secretName: 'not-a-secret' },
  text('llm_base', ''),
  secret('llm_key', 'ai-provider-key'),
] satisfies readonly unknown[]

export const SETTINGS_IN_EFFECT = ['llm_key']
