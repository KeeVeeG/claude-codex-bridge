#!/usr/bin/env node
// Standalone Antigravity bridge host sidecar.
// Reads ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN from the environment (never
// persisting them to disk), publishes an ephemeral TLS 1.2 PSK endpoint into stateDir,
// and cleans up its registration on SIGINT, SIGTERM, or stdin EOF (--exit-on-stdin-close).
import { debuglog } from 'node:util';
import { isMainModule } from '../lib/entry-point.mjs';
import { defaultStateDir } from '../lib/store.mjs';
import { startAntigravityHostServer } from '../lib/antigravity-host.mjs';

export async function runAntigravityHostSidecar({
  env = process.env,
  argv = process.argv.slice(2),
  stdin = process.stdin,
  stderr = process.stderr,
} = {}) {
  if (debuglog('child_process').enabled) {
    stderr.write('Antigravity bridge host did not start: disable NODE_DEBUG child_process tracing.\n');
    return 1;
  }
  const lsAddress = env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) {
    stderr.write('Antigravity bridge host requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN in the environment.\n');
    return 1;
  }

  let host;
  try {
    const stateDir = defaultStateDir({ env });
    host = await startAntigravityHostServer({
      stateDir,
      lsAddress,
      csrfToken,
      env,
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
