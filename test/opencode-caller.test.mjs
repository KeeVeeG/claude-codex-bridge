import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  hasOpenCodeCallerMetadata,
  OPENCODE_META_KEY,
  resolveOpenCodeCaller,
  STANDALONE_REPLY_HINT,
  validateOpenCodeSessionId,
} from '../lib/providers/opencode/caller.mjs';
import { basicAuthHeader } from '../lib/providers/opencode/service.mjs';

async function startSessionStub(t, { password = 'CALLER_PW', sessions = new Map() } = {}) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: 400 }));
      return;
    }
    if (password && req.headers.authorization !== basicAuthHeader('opencode', password)) {
      res.writeHead(401); res.end(); return;
    }
    if (req.url.startsWith('/api/session/')) {
      const id = decodeURIComponent(req.url.slice('/api/session/'.length));
      const found = sessions.get(id);
      if (!found) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: found }));
      return;
    }
    res.writeHead(404); res.end();
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  t.after(async () => {
    for (const s of sockets) s.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}`, password };
}

test('validateOpenCodeSessionId and hasOpenCodeCallerMetadata enforce strict ses_* format fail-closed', () => {
  assert.equal(validateOpenCodeSessionId('ses_abc123_DEF-456'), 'ses_abc123_DEF-456');
  assert.equal(validateOpenCodeSessionId(`ses_${'a'.repeat(200)}`), `ses_${'a'.repeat(200)}`);
  for (const invalid of ['', 'ses_', 'abc_123', 'ses_bad space', 'ses_../etc', `ses_${'a'.repeat(201)}`, null, 42]) {
    assert.throws(() => validateOpenCodeSessionId(invalid), err => err.reason === 'invalid_argument');
    assert.throws(() => validateOpenCodeSessionId(invalid, { reason: 'caller_invalid' }), err => err.reason === 'caller_invalid' && err.application === 'opencode');
  }

  assert.equal(hasOpenCodeCallerMetadata(null), false);
  assert.equal(hasOpenCodeCallerMetadata({}), false);
  assert.equal(hasOpenCodeCallerMetadata({ [OPENCODE_META_KEY]: 'ses_valid_1' }), true);

  for (const badVal of ['', 'not_ses', 123, null, undefined, {}, ['ses_valid_1']]) {
    assert.throws(
      () => hasOpenCodeCallerMetadata({ [OPENCODE_META_KEY]: badVal }),
      err => err.reason === 'caller_invalid' && err.application === 'opencode',
    );
  }
});

test('resolveOpenCodeCaller verifies main sessions, rejects missing/spoofed/subagent/archived callers, and supports --standalone', async t => {
  const sessions = new Map([
    ['ses_main_ok', { id: 'ses_main_ok', title: 'Main Session', time: { updated: 1765274400000 } }],
    ['ses_child_sub', { id: 'ses_child_sub', parentID: 'ses_main_ok', title: 'Subagent', time: { updated: 1765274400000 } }],
    ['ses_archived_old', { id: 'ses_archived_old', title: 'Archived', time: { updated: 1765274400000, archived: 1765274500000 } }],
  ]);
  const stub = await startSessionStub(t, { sessions });

  // 1. Live service + opencodeClient: true -> verified non-standalone caller
  const viaClient = await resolveOpenCodeCaller({
    metadata: { [OPENCODE_META_KEY]: 'ses_main_ok' },
    env: {},
    opencode: stub,
    opencodeClient: true,
  });
  assert.deepEqual(viaClient, { kind: 'opencode', sessionId: 'ses_main_ok', standalone: false });

  // 2. Live service + MULTI_AGENT_BRIDGE_CLIENT=opencode -> verified non-standalone caller
  const viaEnv = await resolveOpenCodeCaller({
    metadata: { [OPENCODE_META_KEY]: 'ses_main_ok' },
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'opencode' },
    opencode: stub,
    opencodeClient: false,
  });
  assert.deepEqual(viaEnv, { kind: 'opencode', sessionId: 'ses_main_ok', standalone: false });

  // 3. Missing _meta['ai.opencode/sessionID'] fails closed with caller_invalid
  await assert.rejects(
    resolveOpenCodeCaller({ metadata: {}, env: {}, opencode: stub, opencodeClient: true }),
    err => err.reason === 'caller_invalid' && err.application === 'opencode',
  );

  // 4. Spoofed _meta['ai.opencode/sessionID'] from non-OpenCode client is rejected even when session exists!
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_main_ok' },
      env: {},
      opencode: stub,
      opencodeClient: false,
    }),
    err => err.reason === 'caller_invalid' && /only accepted from an OpenCode client/.test(err.message),
  );

  // 5. Non-existent session (404 on live service) -> caller_invalid
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_does_not_exist' },
      env: {},
      opencode: stub,
      opencodeClient: true,
    }),
    err => err.reason === 'caller_invalid',
  );

  // 6. Subagent (parentID present) -> access_denied
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_child_sub' },
      env: {},
      opencode: stub,
      opencodeClient: true,
    }),
    err => err.reason === 'access_denied' && err.message === 'Only main OpenCode conversations may use bridge tools; subagent calls are refused.',
  );

  // 7. Archived caller -> caller_invalid
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_archived_old' },
      env: {},
      opencode: stub,
      opencodeClient: true,
    }),
    err => err.reason === 'caller_invalid' && /archived/.test(err.message),
  );

  // 8. Standalone mode (no service.json configured) with opencodeClient: true -> allows outbound with replyHint
  const standaloneClient = await resolveOpenCodeCaller({
    metadata: { [OPENCODE_META_KEY]: 'ses_standalone_1' },
    env: {},
    opencodeClient: true,
  });
  assert.deepEqual(standaloneClient, {
    kind: 'opencode',
    sessionId: 'ses_standalone_1',
    standalone: true,
    replyHint: STANDALONE_REPLY_HINT,
  });

  // 9. Standalone mode with MULTI_AGENT_BRIDGE_CLIENT=opencode -> also allows outbound with replyHint
  const standaloneEnv = await resolveOpenCodeCaller({
    metadata: { [OPENCODE_META_KEY]: 'ses_standalone_2' },
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'opencode' },
    opencodeClient: false,
  });
  assert.deepEqual(standaloneEnv, {
    kind: 'opencode',
    sessionId: 'ses_standalone_2',
    standalone: true,
    replyHint: STANDALONE_REPLY_HINT,
  });

  // 10. Standalone mode with bad credentials on live service fails closed when verify: true
  await assert.rejects(
    resolveOpenCodeCaller({
      metadata: { [OPENCODE_META_KEY]: 'ses_main_ok' },
      env: {},
      opencode: { url: stub.url, password: 'WRONG_PASSWORD' },
      opencodeClient: true,
      verify: true,
    }),
    err => err.reason === 'caller_unverified',
  );
});
