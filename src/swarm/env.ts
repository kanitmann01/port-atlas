/**
 * The environment a swarm CLI inherits, and nothing else.
 *
 * Two groups:
 * - Where the CLI finds its own configuration, credentials and data: HOME and
 *   USERPROFILE (OpenCode derives its data, cache, state and config folders
 *   from the home folder, as `opencode debug paths` shows), APPDATA and
 *   LOCALAPPDATA on Windows, the XDG folders, and the CLI's own
 *   OPENCODE_* config and credential variables.
 * - The minimum a process needs on this machine: PATH and PATHEXT (to find
 *   itself and its tools), SystemRoot, windir, SystemDrive, ComSpec (Windows
 *   process basics, and the shell a `.cmd` shim runs through) and TEMP, TMP
 *   or TMPDIR.
 *
 * Anything else in the parent environment (tokens of other tools, API keys of
 * other providers, the workspace's variables) is dropped.
 */
export const SWARM_ENV_ALLOWLIST = [
  // Process basics.
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'windir',
  'SystemDrive',
  'ComSpec',
  'TEMP',
  'TMP',
  'TMPDIR',
  // Where the CLI finds its configuration, credentials and data.
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  // The CLI's own configuration and credential variables.
  'OPENCODE_API_KEY',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
] as const

/** The allowlisted part of `base` (default the process environment). */
export function swarmEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = new Set(SWARM_ENV_ALLOWLIST.map((name) => name.toLowerCase()))
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && allowed.has(name.toLowerCase())) env[name] = value
  }
  return env
}
