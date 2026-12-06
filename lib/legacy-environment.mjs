const LEGACY_PREFIXES = ['CODEX_CLAUDE_BRIDGE_', 'CLAUDE_CODEX_BRIDGE_'];
const KNOWN_SUFFIXES = new Set([
  'DAEMON',
  'CODEX_BIN',
  'REGISTRY_DIR',
  'SSH_HOST',
  'STATE_DIR',
  'INSTALL_ROOT',
  'ANTIGRAVITY_BIN',
  'ANTIGRAVITY_HOST',
  'CLIENT',
]);

/** Legacy overrides must never silently configure the renamed runtime. */
export function legacyEnvironmentWarnings(env) {
  return Object.keys(env)
    .filter(name => env[name] !== undefined && LEGACY_PREFIXES.some(prefix => name.startsWith(prefix)))
    .sort()
    .map(name => {
      const prefix = LEGACY_PREFIXES.find(candidate => name.startsWith(candidate));
      const suffix = name.slice(prefix.length);
      return KNOWN_SUFFIXES.has(suffix)
        ? `${name} is no longer supported; use MULTI_AGENT_BRIDGE_${suffix} instead.`
        : 'An unrecognized legacy bridge setting was ignored. Consult the supported configuration settings.';
    });
}
