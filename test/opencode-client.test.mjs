import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  deterministicPromptId,
  getOpenCodeSession,
  listOpenCodeSessions,
  sendOpenCodePrompt,
} from '../lib/providers/opencode/client.mjs';
import { basicAuthHeader } from '../lib/providers/opencode/service.mjs';

async function startOpenCodeStub(t, handler) {
  const sockets = new Set();
  const requests = [];
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = rawBody ? JSON.parse(rawBody) : null; } catch { json = null; }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: json, rawBody });
      handler(req, res, json);
    });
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
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

test('listOpenCodeSessions sends exact v2 query, filters subagents/archived/invalid IDs, merges active status, and normalizes timestamps & cursors', async t => {
  const password = 'LIST_PASSWORD_1';
  const expectedAuth = basicAuthHeader('opencode', password);
  const stub = await startOpenCodeStub(t, (req, res) => {
    assert.equal(req.headers.authorization, expectedAuth);
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: 100 }));
      return;
    }
    if (req.url.startsWith('/api/session/active')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { ses_run_1: { type: 'running' } } }));
      return;
    }
    if (req.url.startsWith('/api/session?')) {
      const parsed = new URL(req.url, 'http://127.0.0.1');
      assert.equal(parsed.searchParams.get('parentID'), 'null');
      assert.equal(parsed.searchParams.get('archived'), 'false');
      assert.equal(parsed.searchParams.get('order'), 'desc');
      assert.equal(parsed.searchParams.get('limit'), '5');
      if (parsed.searchParams.get('cursor') === 'page_2_cur') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [{ id: 'ses_page_2', title: 'Page 2 Session', location: { directory: '/repo/p2' }, projectID: 'p2', time: { updated: '2026-12-09T12:00:00.000Z' } }],
          cursor: { next: null },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'ses_run_1', title: 'Line 1\nLine 2\tTitle', location: { directory: 'C:/work/app' }, projectID: 'proj-a', time: { updated: 1765274400000 } },
          { id: 'ses_idle_2', title: 'Idle Chat', location: { directory: 'C:/work/lib' }, projectID: 'proj-b', time: { updated: '2026-12-09T09:00:00Z' } },
          { id: 'ses_child_3', parentID: 'ses_run_1', title: 'Subagent must be filtered' },
          { id: 'ses_archived_4', title: 'Archived must be filtered', time: { archived: 1765270000000 } },
          { id: 'not_a_ses_id', title: 'Invalid ID must be filtered' },
          { id: 'ses_bad/slash', title: 'Slash ID must be filtered' },
        ],
        cursor: { next: 'page_2_cur' },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const opencode = { url: stub.url, password };
  const page1 = await listOpenCodeSessions({ limit: 5, opencode });
  assert.equal(page1.nextCursor, 'page_2_cur');
  assert.deepEqual(page1.warnings, []);
  assert.deepEqual(page1.conversations, [
    {
      id: 'ses_run_1',
      title: 'Line 1 Line 2 Title',
      status: 'running',
      cwd: 'C:/work/app',
      project_id: 'proj-a',
      updated_at: '2025-12-09T10:00:00.000Z',
    },
    {
      id: 'ses_idle_2',
      title: 'Idle Chat',
      status: 'idle',
      cwd: 'C:/work/lib',
      project_id: 'proj-b',
      updated_at: '2026-12-09T09:00:00.000Z',
    },
  ]);

  const page2 = await listOpenCodeSessions({ limit: 5, cursor: page1.nextCursor, opencode });
  assert.equal(page2.nextCursor, null);
  assert.deepEqual(page2.conversations.map(c => c.id), ['ses_page_2']);
});

test('getOpenCodeSession identifies root, child/subagent, archived, 404, and 401/403 responses', async t => {
  const password = 'GET_PASSWORD_2';
  const sessions = new Map([
    ['ses_main_1', { id: 'ses_main_1', title: 'Main', location: { directory: '/w' }, projectID: 'p', time: { updated: 1765274400000 } }],
    ['ses_sub_2', { id: 'ses_sub_2', parentID: 'ses_main_1', title: 'Child', time: { updated: 1765274400000 } }],
    ['ses_arch_3', { id: 'ses_arch_3', title: 'Archived', time: { updated: 1765274400000, archived: 1765274500000 } }],
  ]);
  const stub = await startOpenCodeStub(t, (req, res) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: 200 }));
      return;
    }
    if (req.headers.authorization !== basicAuthHeader('opencode', password)) {
      res.writeHead(401); res.end(); return;
    }
    const id = decodeURIComponent(req.url.slice('/api/session/'.length));
    const found = sessions.get(id);
    if (!found) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: found }));
  });

  const opencode = { url: stub.url, password };
  const main = await getOpenCodeSession({ sessionId: 'ses_main_1', opencode });
  assert.equal(main.isChild, false);
  assert.equal(main.isArchived, false);
  assert.equal(main.session.id, 'ses_main_1');

  const child = await getOpenCodeSession({ sessionId: 'ses_sub_2', opencode });
  assert.equal(child.isChild, true);
  assert.equal(child.isArchived, false);

  const archived = await getOpenCodeSession({ sessionId: 'ses_arch_3', opencode });
  assert.equal(archived.isChild, false);
  assert.equal(archived.isArchived, true);

  await assert.rejects(
    getOpenCodeSession({ sessionId: 'ses_missing_99', opencode }),
    err => err.reason === 'target_unavailable',
  );
  await assert.rejects(
    getOpenCodeSession({ sessionId: 'ses_main_1', opencode: { url: stub.url, password: 'WRONG' } }),
    err => err.reason === 'route_unverified',
  );
  await assert.rejects(
    getOpenCodeSession({ sessionId: 'bad-id', opencode }),
    err => err.reason === 'invalid_argument',
  );
});

test('sendOpenCodePrompt queues idempotently with deterministic msg_bridge_* ID and classifies all error modes safely', async t => {
  const idA = deterministicPromptId('msg_1', { fromKind: 'claude', fromId: 'cl-1' });
  const idB = deterministicPromptId('msg-1', { fromKind: 'claude', fromId: 'cl-1' });
  const idC = deterministicPromptId('msg1', { fromKind: 'claude', fromId: 'cl-1' });
  assert.match(idA, /^msg_bridge_[0-9a-f]{32}$/);
  assert.match(idB, /^msg_bridge_[0-9a-f]{32}$/);
  assert.match(idC, /^msg_bridge_[0-9a-f]{32}$/);
  assert.equal(new Set([idA, idB, idC]).size, 3, 'msg_1, msg-1, and msg1 from same sender must produce 3 distinct IDs');

  const idCodex = deterministicPromptId('msg-1', { fromKind: 'codex', fromId: 'cx-1' });
  assert.notEqual(idB, idCodex, 'Claude msg-1 and Codex msg-1 must produce distinct prompt IDs');
  assert.equal(
    deterministicPromptId('msg-1', { fromKind: 'claude', fromId: 'cl-1' }),
    idB,
    'exact retry with same sender + messageId must produce identical prompt ID',
  );

  const password = 'SEND_PASSWORD_3';
  let promptMode = 'ok';
  const promptCalls = [];

  const stub = await startOpenCodeStub(t, (req, res, body) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: 300 }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_target_1/prompt') {
      promptCalls.push(body);
      if (promptMode === 'ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: body.id } }));
        return;
      }
      if (promptMode === '404') { res.writeHead(404); res.end(); return; }
      if (promptMode === '409_archived') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'session_archived', message: 'Session is archived' } }));
        return;
      }
      if (promptMode === '409_conflict') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'message_conflict', message: 'Message ID already exists with different text' } }));
        return;
      }
      if (promptMode === '400') { res.writeHead(400); res.end(); return; }
      if (promptMode === '401') { res.writeHead(401); res.end(); return; }
      if (promptMode === '500') { res.writeHead(500); res.end(); return; }
      if (promptMode === 'disconnect') { req.socket.destroy(); return; }
    }
    res.writeHead(404);
    res.end();
  });

  const opencode = { url: stub.url, password };
  const metadata = { bridge_source: 'multi-agent-bridge', bridge_message_id: 'msg-1', bridge_from_app: 'claude', bridge_from_id: 'cl-1' };

  // Success -> { status: 'queued', queue_id, acknowledged: true }
  const expectedPromptId = deterministicPromptId('msg-1', { fromKind: 'claude', fromId: 'cl-1' });
  const sent = await sendOpenCodePrompt({
    sessionId: 'ses_target_1',
    messageId: 'msg-1',
    fromKind: 'claude',
    fromId: 'cl-1',
    text: 'Hello OpenCode!',
    metadata,
    opencode,
  });
  assert.deepEqual(sent, { status: 'queued', queue_id: expectedPromptId, acknowledged: true });
  assert.deepEqual(promptCalls[0], {
    id: expectedPromptId,
    text: 'Hello OpenCode!',
    delivery: 'queue',
    resume: true,
    metadata,
  });

  // Pre-cancelled call never dispatches POST /prompt and does not set deliveryUnknown
  const preCancelled = new AbortController();
  preCancelled.abort();
  const countBefore = promptCalls.length;
  await assert.rejects(
    sendOpenCodePrompt({ sessionId: 'ses_target_1', messageId: 'msg-cancel', text: 'Never sent', signal: preCancelled.signal, opencode }),
    err => err.name === 'AbortError' && err.deliveryUnknown !== true,
  );
  assert.equal(promptCalls.length, countBefore);

  // Definite non-delivery HTTP statuses (deliveryUnknown !== true)
  for (const [mode, expectedReason] of [
    ['404', 'target_unavailable'],
    ['409_archived', 'target_unavailable'],
    ['409_conflict', 'id_conflict'],
    ['400', 'invalid_argument'],
    ['401', 'route_unverified'],
  ]) {
    promptMode = mode;
    await assert.rejects(
      sendOpenCodePrompt({ sessionId: 'ses_target_1', messageId: `msg-${mode}`, text: 'Test', opencode }),
      err => err.reason === expectedReason && err.deliveryUnknown !== true,
      `mode ${mode}`,
    );
  }

  // Post-dispatch 5xx and transport drop -> deliveryUnknown: true (delivery_unconfirmed)
  for (const mode of ['500', 'disconnect']) {
    promptMode = mode;
    await assert.rejects(
      sendOpenCodePrompt({ sessionId: 'ses_target_1', messageId: `msg-${mode}`, text: 'Uncertain', opencode }),
      err => err.deliveryUnknown === true && err.reason === 'delivery_unconfirmed',
      `mode ${mode}`,
    );
  }
});

test('security H2 & L10d: listOpenCodeSessions and sendOpenCodePrompt abort stalled 200 OK bodies promptly, reject invalid UTF-8, and fail closed on NODE_DEBUG_NATIVE', async t => {
  let listMode = 'stall';
  let promptMode = 'stall';
  let promptHits = 0;

  const stub = await startOpenCodeStub(t, (req, res) => {
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.5.0', pid: 600 }));
      return;
    }
    if (req.url === '/api/session/active') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    if (req.url.startsWith('/api/session?')) {
      if (listMode === 'stall') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.flushHeaders();
        return;
      }
      if (listMode === 'bad_utf8') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
        return;
      }
    }
    if (req.method === 'POST' && req.url === '/api/session/ses_target_1/prompt') {
      promptHits++;
      if (promptMode === 'stall') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.flushHeaders();
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });

  const opencode = { url: stub.url };

  // 1. listOpenCodeSessions aborts stalled body via timeoutMs and AbortSignal.
  const t0 = Date.now();
  await assert.rejects(
    listOpenCodeSessions({ opencode, timeoutMs: 120 }),
    err => err.reason === 'route_unverified',
  );
  assert.ok(Date.now() - t0 < 3000, 'stalled /api/session body must abort within timeoutMs');

  const acList = new AbortController();
  setTimeout(() => acList.abort(new Error('cancel-list')), 70);
  await assert.rejects(
    listOpenCodeSessions({ opencode, signal: acList.signal, timeoutMs: 10_000 }),
    err => err.name === 'AbortError' || err.code === 'ABORT_ERR',
  );

  // 2. Invalid UTF-8 in /api/session fails cleanly with protocol_incompatible.
  listMode = 'bad_utf8';
  await assert.rejects(
    listOpenCodeSessions({ opencode, timeoutMs: 1000 }),
    err => err.reason === 'protocol_incompatible',
  );

  // 3. sendOpenCodePrompt aborts stalled 200 OK body via timeoutMs and AbortSignal (deliveryUnknown: true).
  const t1 = Date.now();
  await assert.rejects(
    sendOpenCodePrompt({ sessionId: 'ses_target_1', messageId: 'stall-1', text: 'Hi', opencode, timeoutMs: 120 }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
  );
  assert.ok(Date.now() - t1 < 3000, 'stalled POST /prompt body must abort within timeoutMs');

  const acSend = new AbortController();
  setTimeout(() => acSend.abort(new Error('cancel-send')), 70);
  await assert.rejects(
    sendOpenCodePrompt({ sessionId: 'ses_target_1', messageId: 'stall-2', text: 'Hi', opencode, signal: acSend.signal, timeoutMs: 10_000 }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true && err.name === 'AbortError',
  );

  // 4. NODE_DEBUG_NATIVE fails closed with access_denied and deliveryUnknown: false before dispatching POST.
  const beforeHits = promptHits;
  await assert.rejects(
    sendOpenCodePrompt({
      sessionId: 'ses_target_1',
      messageId: 'debug-blocked',
      text: 'Secret',
      env: { NODE_DEBUG_NATIVE: 'http' },
      opencode,
    }),
    err => err.reason === 'access_denied' && err.deliveryUnknown === false,
  );
  assert.equal(promptHits, beforeHits);
});
