// Central provider registry for Claude Code, Codex, and Antigravity.

import { claudeProvider } from './claude/index.mjs';
import { codexProvider } from './codex/index.mjs';
import { antigravityProvider } from './antigravity/index.mjs';

export const PROVIDERS = Object.freeze(Object.assign(Object.create(null), {
  claude: claudeProvider,
  codex: codexProvider,
  antigravity: antigravityProvider,
}));

export const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));

export function getProvider(app) {
  return typeof app === 'string' && Object.hasOwn(PROVIDERS, app) ? PROVIDERS[app] : null;
}

export { claudeProvider, codexProvider, antigravityProvider };
