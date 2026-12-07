#!/usr/bin/env node
// Standalone Antigravity bridge host sidecar.
// Reads ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN from the environment (never
// persisting them to disk), publishes an ephemeral TLS 1.2 PSK endpoint into stateDir,
// and cleans up its registration on SIGINT, SIGTERM, or stdin EOF (--exit-on-stdin-close).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLocalAbsolutePath } from '../lib/child-env.mjs';
import { isMainModule } from '../lib/entry-point.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../lib/node-debug.mjs';
import { readBoundedJson } from '../lib/state-files.mjs';
import { defaultStateDir } from '../lib/store.mjs';
import { startAntigravityHostServer } from '../lib/providers/antigravity/host.mjs';

const MAX_CONFIG_BYTES = 65_536;
const STAGED_MCP_CONFIG_URL = new URL('../config/mcp-source.json', import.meta.url);
const PINNED_SIDECAR_KEYS = ['MULTI_AGENT_BRIDGE_STATE_DIR', 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN'];

function readPinnedSidecarEnv(configUrl = STAGED_MCP_CONFIG_URL) {
  const pinned = {};
  try {
    const file = configUrl instanceof URL ? fileURLToPath(configUrl) : String(configUrl);
    const parentStat = fs.lstatSync(path.dirname(file));
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) return pinned;
    const parsed = readBoundedJson(file, MAX_CONFIG_BYTES, {
      invalid: () => new Error('Invalid staged MCP config.'),
      validate: value => value,
    });
    const serverEnv = parsed?.mcpServers?.['multi-agent-bridge']?.env;
    if (!serverEnv || typeof serverEnv !== 'object' || Array.isArray(serverEnv)) return pinned;
    for (const key of PINNED_SIDECAR_KEYS) {
      const value = serverEnv[key];
      if (typeof value === 'string' && value.trim() && isLocalAbsolutePath(value) && !value.includes('${')) {
        pinned[key] = value;
      }
    }
  } catch {
    // Missing or unreadable staged config falls back to ambient environment defaults.
  }
  return pinned;
}

export async function runAntigravityHostSidecar({
  env = process.env,
  argv = process.argv.slice(2),
  stdin = process.stdin,
  stderr = process.stderr,
  configUrl = STAGED_MCP_CONFIG_URL,
} = {}) {
  if (hasUnsafeNodeDebug(env)) {
    stderr.write(`Antigravity bridge host did not start: ${UNSAFE_NODE_DEBUG_ADVICE}\n`);
    return 1;
  }
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) {
    stderr.write('Antigravity bridge host requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN in the environment.\n');
    return 1;
  }

  const effectiveEnv = { ...env };
  const pinned = readPinnedSidecarEnv(configUrl);
  for (const key of PINNED_SIDECAR_KEYS) {
    if (!effectiveEnv[key] && pinned[key]) effectiveEnv[key] = pinned[key];
  }

  let host;
  try {
    const stateDir = defaultStateDir({ env: effectiveEnv });
    host = await startAntigravityHostServer({
      stateDir,
      lsAddress,
      csrfToken,
      env: effectiveEnv,
      unref: false,
    });
  } catch (error) {
    stderr.write(`Antigravity bridge host failed to start: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    return 1;
  }

  const exitOnStdinClose = argv.includes('--exit-on-stdin-close');
  await new Promise(resolve => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      if (exitOnStdinClose) {
        stdin.off('end', shutdown);
        stdin.off('close', shutdown);
        stdin.off('error', shutdown);
      }
      Promise.resolve(host.close()).catch(() => {}).then(resolve);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    if (exitOnStdinClose) {
      if (stdin.destroyed || stdin.readableEnded) {
        shutdown();
        return;
      }
      stdin.on('end', shutdown);
      stdin.on('close', shutdown);
      stdin.on('error', shutdown);
      stdin.resume();
    }
  });
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await runAntigravityHostSidecar();
}
