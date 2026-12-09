#!/usr/bin/env node
// Standalone Antigravity bridge host daemon/sidecar.
// Reads ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN from the environment (never
// persisting them to disk), deduplicates against an already-live host for the same LS,
// publishes an ephemeral TLS 1.2 PSK endpoint into stateDir, monitors LS liveness,
// and cleans up its registration on SIGINT, SIGTERM, LS exit, or stdin EOF (--exit-on-stdin-close).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLocalAbsolutePath } from '../lib/child-env.mjs';
import { isMainModule, releaseOwnCwd } from '../lib/entry-point.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../lib/node-debug.mjs';
import { readBoundedJson } from '../lib/state-files.mjs';
import { defaultStateDir } from '../lib/store.mjs';
import { listAntigravityConversationsDirect } from '../lib/providers/antigravity/client.mjs';
import { findLiveAntigravityHostForLs, startAntigravityHostServer } from '../lib/providers/antigravity/host.mjs';

const MAX_CONFIG_BYTES = 65_536;
const STAGED_MCP_CONFIG_URL = new URL('../config/mcp-source.json', import.meta.url);
const PINNED_SIDECAR_KEYS = ['MULTI_AGENT_BRIDGE_STATE_DIR', 'MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN'];
const DEFAULT_LIVENESS_INTERVAL_MS = 30_000;
const DEFAULT_LIVENESS_TIMEOUT_MS = 4_000;
const DEFAULT_LIVENESS_FAILURE_LIMIT = 3;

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

function createStderrWriter(stderr) {
  let pendingWrites = 0;
  let finished = false;
  let detachTimer = null;
  const ignoreStderrError = () => {};
  const detachIfDone = () => {
    if (!finished || pendingWrites !== 0 || detachTimer) return;
    // Node's Writable onwriteError invokes write callbacks before emitting 'error'
    // on process.nextTick; defer detachment to setImmediate so async EPIPE never escapes.
    detachTimer = setImmediate(() => {
      detachTimer = null;
      if (finished && pendingWrites === 0) stderr?.off?.('error', ignoreStderrError);
    });
    detachTimer.unref?.();
  };
  stderr?.on?.('error', ignoreStderrError);
  return {
    write(text) {
      if (!stderr || stderr.destroyed || stderr.writableEnded) return;
      if (detachTimer) { clearImmediate(detachTimer); detachTimer = null; }
      pendingWrites++;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        pendingWrites--;
        detachIfDone();
      };
      try {
        stderr.write(text, done);
      } catch {
        done();
      }
    },
    dispose() {
      finished = true;
      detachIfDone();
    },
  };
}

export async function runAntigravityHostSidecar({
  env = process.env,
  argv = process.argv.slice(2),
  stdin = process.stdin,
  stderr = process.stderr,
  configUrl = STAGED_MCP_CONFIG_URL,
  livenessIntervalMs = DEFAULT_LIVENESS_INTERVAL_MS,
  livenessTimeoutMs = DEFAULT_LIVENESS_TIMEOUT_MS,
  livenessFailureLimit = DEFAULT_LIVENESS_FAILURE_LIMIT,
} = {}) {
  const logError = createStderrWriter(stderr);
  try {
    if (hasUnsafeNodeDebug(env)) {
      logError.write(`Antigravity bridge host did not start: ${UNSAFE_NODE_DEBUG_ADVICE}\n`);
      return 1;
    }
    const lsAddress = env.ANTIGRAVITY_LS_ADDRESS;
    const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN;
    if (!lsAddress || !csrfToken) {
      logError.write('Antigravity bridge host requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN in the environment.\n');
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
      const existing = await findLiveAntigravityHostForLs({ stateDir, lsAddress, csrfToken });
      if (existing) {
        logError.write(`Antigravity bridge host is already running for this Language Server (pid ${existing.pid}, port ${existing.port}).\n`);
        return 0;
      }
      host = await startAntigravityHostServer({
        stateDir,
        lsAddress,
        csrfToken,
        env: effectiveEnv,
        unref: false,
      });
    } catch (error) {
      logError.write(`Antigravity bridge host failed to start: ${error instanceof Error ? error.message : 'unknown error'}\n`);
      return 1;
    }

    const exitOnStdinClose = argv.includes('--exit-on-stdin-close');
    await new Promise(resolve => {
      let stopping = false;
      let probing = false;
      let consecutiveFailures = 0;
      let probeController = null;
      let livenessTimer = null;

      const shutdown = () => {
        if (stopping) return;
        stopping = true;
        if (livenessTimer) {
          clearInterval(livenessTimer);
          livenessTimer = null;
        }
        if (probeController) {
          try { probeController.abort(); } catch { /* ignore */ }
          probeController = null;
        }
        process.off('SIGINT', shutdown);
        process.off('SIGTERM', shutdown);
        if (exitOnStdinClose) {
          stdin.off('end', shutdown);
          stdin.off('close', shutdown);
          stdin.off('error', shutdown);
        }
        Promise.resolve(host.close()).catch(() => {}).then(resolve);
      };

      if (Number.isFinite(livenessIntervalMs) && livenessIntervalMs > 0) {
        livenessTimer = setInterval(async () => {
          if (stopping || probing) return;
          probing = true;
          probeController = new AbortController();
          try {
            await listAntigravityConversationsDirect({
              lsAddress,
              csrfToken,
              limit: 1,
              signal: probeController.signal,
              timeoutMs: livenessTimeoutMs,
            });
            consecutiveFailures = 0;
          } catch (error) {
            if (stopping) return;
            if (error?.reason === 'route_unavailable' || error?.reason === 'access_denied') {
              consecutiveFailures++;
              if (consecutiveFailures >= livenessFailureLimit) {
                logError.write('Antigravity Language Server is no longer reachable; shutting down bridge host.\n');
                shutdown();
              }
            }
          } finally {
            probing = false;
            probeController = null;
          }
        }, livenessIntervalMs);
        livenessTimer.unref?.();
      }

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
  } finally {
    logError.dispose();
  }
}

if (isMainModule(import.meta.url)) {
  releaseOwnCwd(import.meta.url);
  process.stderr.on('error', () => {});
  process.exitCode = await runAntigravityHostSidecar();
}
