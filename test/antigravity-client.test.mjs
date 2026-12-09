import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  getAntigravityConversationDirect,
  listAntigravityConversationsDirect,
  normalizeAntigravityStatus,
  sendAntigravityMessageDirect,
  validateLoopbackAddress,
} from '../lib/providers/antigravity/client.mjs';
import { listAntigravityConversations, startAntigravityHostServer } from '../lib/providers/antigravity/host.mjs';
import { nativeFixture } from './native-helpers.mjs';

const fakeCliPath = fileURLToPath(new URL('./fixtures/fake-antigravity-cli.mjs', import.meta.url));

async function mockConnectServer(t, handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = rawBody ? JSON.parse(rawBody) : {}; } catch {}
      const info = { method: req.method, url: req.url, headers: { ...req.headers }, rawBody, json };
      requests.push(info);
      try {
        await handler(info, req, res);
      } catch (error) {
        if (!res.headersSent) res.writeHead(500);
        if (!res.writableEnded) res.end(String(error));
      }
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    if (!server.listening) return;
    await new Promise(resolve => server.close(resolve));
  };
  t.after(close);
  const { port } = server.address();
  return { lsAddress: `127.0.0.1:${port}`, port, requests, close };
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('validateLoopbackAddress accepts localhost, 127.0.0.1, and [::1] with valid ports and rejects all others', () => {
  assert.deepEqual(validateLoopbackAddress('localhost:8080'), { host: 'localhost', port: 8080, address: 'localhost:8080' });
  assert.deepEqual(validateLoopbackAddress('LOCALHOST:1'), { host: 'localhost', port: 1, address: 'localhost:1' });
  assert.deepEqual(validateLoopbackAddress('127.0.0.1:43210'), { host: '127.0.0.1', port: 43210, address: '127.0.0.1:43210' });
  assert.deepEqual(validateLoopbackAddress('[::1]:65535'), { host: '::1', port: 65535, address: '[::1]:65535' });

  const invalid = [
    '',
    null,
    undefined,
    1234,
    'example.com:8080',
    '0.0.0.0:8080',
    '192.168.1.10:8080',
    '127.0.0.2:8080',
    '::1:8080',
    'localhost:0',
    'localhost:65536',
    'localhost:99999',
    'localhost:-1',
    'localhost:abc',
    'localhost',
    'http://127.0.0.1:8080',
    'https://localhost:8080',
    '127.0.0.1:8080/path',
    'user:pass@127.0.0.1:8080',
    '127.0.0.1:8080?x=1',
    ' 127.0.0.1:8080',
    '127.0.0.1:8080\r\n',
    '127.0.0.1:8080\0',
  ];
  for (const addr of invalid) {
    assert.throws(
      () => validateLoopbackAddress(addr),
      err => err.reason === 'invalid_argument',
      `expected invalid_argument for ${JSON.stringify(addr)}`,
    );
  }
});

test('normalizeAntigravityStatus maps Connect runState values cleanly', () => {
  assert.equal(normalizeAntigravityStatus('RUN_STATE_IDLE'), 'idle');
  assert.equal(normalizeAntigravityStatus('RUN_STATE_RUNNING'), 'running');
  assert.equal(normalizeAntigravityStatus('RUN_STATE_CANCELLING'), 'cancelling');
  assert.equal(normalizeAntigravityStatus('RUN_STATE_SOMETHING_NEW'), 'unknown');
  assert.equal(normalizeAntigravityStatus(undefined), 'unknown');
});

test('listAntigravityConversationsDirect and getAntigravityConversationDirect send Connect headers and normalize records', async t => {
  const token = 'csrf-secret-token-12345';
  const server = await mockConnectServer(t, (info, _req, res) => {
    assert.equal(info.method, 'POST');
    assert.equal(info.headers['connect-protocol-version'], '1');
    assert.equal(info.headers['x-antigravity-csrf-token'], token);
    assert.equal(info.headers['content-type'], 'application/json');

    if (info.url === '/product.v1.ConversationService/ListConversations') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        conversations: [
          {
            conversationId: 'conv-idle',
            annotations: { title: 'Idle\nTask\tOne', projectId: 'proj-a', archived: false },
            state: { runState: 'RUN_STATE_IDLE' },
            updatedAt: '2026-12-06T01:00:00Z',
          },
          {
            conversationId: 'conv-running',
            state: { summary: 'Busy Summary', runState: 'RUN_STATE_RUNNING' },
            projectId: 'proj-b',
            updateTime: '2026-12-06T02:00:00Z',
          },
          {
            conversationId: 'conv-cancelling',
            title: 'Cancelling Task',
            runState: 'RUN_STATE_CANCELLING',
          },
          {
            conversationId: 'conv-weird',
            title: 'Future State',
            runState: 'RUN_STATE_FUTURE',
          },
          {
            conversationId: 'conv-archived',
            annotations: { title: 'Archived', archived: true },
            state: { runState: 'RUN_STATE_IDLE' },
          },
          { notAnId: true },
        ],
      }));
      return;
    }

    if (info.url === '/product.v1.ConversationService/GetConversation') {
      if (info.json.conversationId === 'conv-idle') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            conversationId: 'conv-idle',
            annotations: { title: 'Idle Task One', archived: false },
            state: { runState: 'RUN_STATE_IDLE' },
            projectId: 'proj-a',
            updatedAt: '2026-12-06T01:00:00Z',
          },
        }));
        return;
      }
      if (info.json.conversationId === 'conv-archived') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: {
            conversationId: 'conv-archived',
            annotations: { title: 'Archived', archived: true },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }));
        return;
      }
      if (info.json.conversationId === 'conv-mismatch') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversation: { conversationId: 'other-id', state: { runState: 'RUN_STATE_IDLE' } },
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'not_found', message: 'missing' }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  const listed = await listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: token, limit: 10 });
  assert.equal(server.requests[0].json.pageSize, 10);
  assert.equal(server.requests[0].json.includeArchived, false);
  assert.equal(listed.conversations.length, 4);
  assert.deepEqual(listed.conversations.map(c => [c.conversation_id, c.status, c.title]), [
    ['conv-idle', 'idle', 'Idle Task One'],
    ['conv-running', 'running', 'Busy Summary'],
    ['conv-cancelling', 'cancelling', 'Cancelling Task'],
    ['conv-weird', 'unknown', 'Future State'],
  ]);
  assert.equal(listed.warnings.length, 1);
  assert.match(listed.warnings[0], /malformed/i);

  const got = await getAntigravityConversationDirect({
    lsAddress: server.lsAddress,
    csrfToken: token,
    conversationId: 'conv-idle',
  });
  assert.equal(got.conversation_id, 'conv-idle');
  assert.equal(got.status, 'idle');
  assert.equal(got.archived, false);

  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: token, conversationId: 'conv-archived' }),
    err => err.reason === 'target_unavailable',
  );
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: token, conversationId: 'conv-mismatch' }),
    err => err.reason === 'protocol_incompatible',
  );
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: token, conversationId: 'conv-404' }),
    err => err.reason === 'target_unavailable',
  );
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: token, limit: 0 }),
    err => err.reason === 'invalid_argument',
  );
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: token, limit: 101 }),
    err => err.reason === 'invalid_argument',
  );
});

test('Connect RPC maps HTTP 401/403, 404/not_found, malformed JSON, >4 MiB, ECONNREFUSED, and AbortSignal', async t => {
  let mode = '401';
  let slowTimer = null;
  const server = await mockConnectServer(t, (_info, _req, res) => {
    if (mode === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unauthenticated' }));
    } else if (mode === '403') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'permission_denied' }));
    } else if (mode === 'connect_not_found') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'not_found', message: 'gone' }));
    } else if (mode === 'malformed_json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{broken json');
    } else if (mode === 'oversized') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const chunk = Buffer.alloc(64 * 1024, 0x61); // 'a'
      for (let i = 0; i < 66; i++) {
        if (res.destroyed) break;
        res.write(chunk);
      }
      res.end();
    } else if (mode === 'slow') {
      slowTimer = setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversations: [] }));
        }
      }, 15_000);
      slowTimer.unref?.();
    }
  });
  t.after(() => clearTimeout(slowTimer));

  mode = '401';
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'access_denied',
  );

  mode = '403';
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'access_denied',
  );

  mode = 'connect_not_found';
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-1' }),
    err => err.reason === 'target_unavailable',
  );

  mode = 'malformed_json';
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'protocol_incompatible',
  );

  mode = 'oversized';
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'protocol_incompatible',
  );

  // In-flight AbortSignal cancellation.
  mode = 'slow';
  const controller = new AbortController();
  const pending = listAntigravityConversationsDirect({
    lsAddress: server.lsAddress,
    csrfToken: 'tok',
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(new Error('user cancelled')), 40);
  await assert.rejects(pending, err => err.code === 'ABORT_ERR' || err.reason === 'cancelled');

  // ECONNREFUSED after closing local server.
  const deadAddress = server.lsAddress;
  await server.close();
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: deadAddress, csrfToken: 'tok' }),
    err => err.reason === 'route_unavailable',
  );
});

test('sendAntigravityMessageDirect uses shell:false, preserves metacharacters, strips caller env, and confirms recipientId', async t => {
  const fixture = await nativeFixture(t);
  const logFile = path.join(fixture.root, 'cli.jsonl');
  const trickyBody = 'Hello & | > < ^ %PATH% $HOME "double" \'single\' `tick`\nLine 2 🦊';
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  let observedShellOption = null;
  const spyExecFile = (command, args, options, callback) => {
    observedShellOption = options.shell;
    return execFile(command, args, options, callback);
  };

  const result = await sendAntigravityMessageDirect({
    lsAddress: '127.0.0.1:44444',
    csrfToken: 'csrf-tok-abc',
    conversationId: 'conv-target-1',
    title: 'Bridge\nTitle',
    text: trickyBody,
    binary,
    env: {
      ...process.env,
      FAKE_ANTIGRAVITY_LOG_FILE: logFile,
      FAKE_ANTIGRAVITY_MODE: 'ok',
      ANTIGRAVITY_CONVERSATION_ID: 'caller-conv-must-strip',
      ANTIGRAVITY_PROJECT_ID: 'caller-proj-must-strip',
    },
    execFileImpl: spyExecFile,
  });

  assert.equal(observedShellOption, false);
  assert.deepEqual(result, { status: 'submitted', method: 'agentapi', recipientId: 'conv-target-1' });

  const calls = readJsonl(logFile);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].title, 'Bridge Title');
  assert.equal(calls[0].recipientId, 'conv-target-1');
  assert.equal(calls[0].content, trickyBody);
  assert.equal(calls[0].lsAddress, '127.0.0.1:44444');
  assert.equal(calls[0].csrfToken, 'csrf-tok-abc');
  assert.equal(calls[0].hasConversationIdEnv, false, 'ANTIGRAVITY_CONVERSATION_ID must be stripped');
  assert.equal(calls[0].hasProjectIdEnv, false, 'ANTIGRAVITY_PROJECT_ID must be stripped');
});

test('sendAntigravityMessageDirect distinguishes pre-spawn ENOENT and pre-delivery errors from post-spawn deliveryUnknown failures', async t => {
  const fixture = await nativeFixture(t);
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };
  const baseEnv = { ...process.env };

  // 1. Pre-spawn ENOENT -> deliveryUnknown: false, route_unavailable.
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: '127.0.0.1:44444',
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hello',
      binary: { command: path.join(fixture.root, 'no-such-binary-xyz'), prefixArgs: ['agentapi'] },
      env: baseEnv,
    }),
    err => err.reason === 'route_unavailable' && err.deliveryUnknown === false,
  );

  // 2. Non-zero pre-delivery JSON error -> deliveryUnknown: false, request_rejected.
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: '127.0.0.1:44444',
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hello',
      binary,
      env: { ...baseEnv, FAKE_ANTIGRAVITY_MODE: 'pre_delivery_error' },
    }),
    err => err.reason === 'request_rejected' && err.deliveryUnknown === false,
  );

  // 3. Wrong recipientId mismatch -> deliveryUnknown: true, delivery_unconfirmed.
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: '127.0.0.1:44444',
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hello',
      binary,
      env: { ...baseEnv, FAKE_ANTIGRAVITY_MODE: 'wrong_recipient' },
    }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
  );

  // 4. Malformed stdout -> deliveryUnknown: true, delivery_unconfirmed.
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: '127.0.0.1:44444',
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hello',
      binary,
      env: { ...baseEnv, FAKE_ANTIGRAVITY_MODE: 'malformed' },
    }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
  );

  // 5. Non-zero opaque failure -> deliveryUnknown: true, delivery_unconfirmed.
  await assert.rejects(
    sendAntigravityMessageDirect({
      lsAddress: '127.0.0.1:44444',
      csrfToken: 'tok',
      conversationId: 'conv-1',
      text: 'hello',
      binary,
      env: { ...baseEnv, FAKE_ANTIGRAVITY_MODE: 'opaque_error' },
    }),
    err => err.reason === 'delivery_unconfirmed' && err.deliveryUnknown === true,
  );

  // 6. Post-spawn abort during slow CLI execution -> deliveryUnknown: true, cancelled.
  const logFile = path.join(fixture.root, 'abort-cli.jsonl');
  const controller = new AbortController();
  const sending = sendAntigravityMessageDirect({
    lsAddress: '127.0.0.1:44444',
    csrfToken: 'tok',
    conversationId: 'conv-1',
    text: 'hello slow',
    binary,
    env: { ...baseEnv, FAKE_ANTIGRAVITY_MODE: 'sleep', FAKE_ANTIGRAVITY_SLEEP_MS: '15000', FAKE_ANTIGRAVITY_LOG_FILE: logFile },
    signal: controller.signal,
  });
  // Wait until the fake CLI actually started and wrote its log line before aborting.
  const deadline = Date.now() + 10_000;
  while (readJsonl(logFile).length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(readJsonl(logFile).length, 1, 'fake CLI should have started before abort');
  controller.abort(new Error('cancel mid-send'));
  await assert.rejects(
    sending,
    err => err.deliveryUnknown === true && (err.reason === 'cancelled' || err.code === 'ABORT_ERR'),
  );
});

test('H3: getAntigravityConversationDirect rejects empty { conversation: {} } and non-object conversation shapes', async t => {
  let payload = {};
  const server = await mockConnectServer(t, (_info, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });

  // Empty conversation object or empty top-level object with no identifying metadata -> target_unavailable
  for (const empty of [{ conversation: {} }, {}]) {
    payload = empty;
    await assert.rejects(
      getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-missing' }),
      err => err.reason === 'target_unavailable',
      `expected target_unavailable for ${JSON.stringify(empty)}`,
    );
  }

  // Non-object conversation envelope -> protocol_incompatible
  for (const bad of [{ conversation: 'bad' }, { conversation: null }, { conversation: [] }, { conversation: 42 }]) {
    payload = bad;
    await assert.rejects(
      getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-bad' }),
      err => err.reason === 'protocol_incompatible',
      `expected protocol_incompatible for ${JSON.stringify(bad)}`,
    );
  }
});

test('H6: ENAMETOOLONG and E2BIG spawn errors map to queued_message_too_long with deliveryUnknown: false', async () => {
  const binary = { command: process.execPath, prefixArgs: ['agentapi'] };

  // Async callback spawn errors
  for (const code of ['ENAMETOOLONG', 'E2BIG']) {
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: '127.0.0.1:44444',
        csrfToken: 'tok',
        conversationId: 'conv-1',
        text: 'hello',
        binary,
        execFileImpl(_cmd, _args, _opts, cb) {
          const err = Object.assign(new Error(`spawn ${code}`), { code, syscall: 'spawn' });
          queueMicrotask(() => cb(err, '', ''));
          return { kill() {} };
        },
      }),
      err => err.reason === 'queued_message_too_long' && err.deliveryUnknown === false,
    );
  }

  // Synchronous throw spawn errors
  for (const code of ['ENAMETOOLONG', 'E2BIG']) {
    await assert.rejects(
      sendAntigravityMessageDirect({
        lsAddress: '127.0.0.1:44444',
        csrfToken: 'tok',
        conversationId: 'conv-1',
        text: 'hello',
        binary,
        execFileImpl() {
          throw Object.assign(new Error(`spawn ${code}`), { code, syscall: 'spawn' });
        },
      }),
      err => err.reason === 'queued_message_too_long' && err.deliveryUnknown === false,
    );
  }
});

test('2A-M6: HTTP 404 decodes JSON first so unimplemented, non-JSON, empty, and ListConversations 404 map to protocol_incompatible', async t => {
  let responseBody = '';
  let contentType = 'application/json';
  const server = await mockConnectServer(t, (_info, _req, res) => {
    res.writeHead(404, { 'Content-Type': contentType });
    res.end(responseBody);
  });

  // 1. {"code":"unimplemented"} on HTTP 404 -> protocol_incompatible (both GetConversation and ListConversations).
  responseBody = JSON.stringify({ code: 'unimplemented', message: 'method not implemented' });
  contentType = 'application/json';
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-1' }),
    err => err.reason === 'protocol_incompatible',
  );
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'protocol_incompatible',
  );

  // 2. Non-JSON 404 -> protocol_incompatible (both methods).
  responseBody = '404 page not found';
  contentType = 'text/plain';
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-1' }),
    err => err.reason === 'protocol_incompatible',
  );
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'protocol_incompatible',
  );

  // 3. Empty 404 -> protocol_incompatible (both methods).
  responseBody = '';
  contentType = 'application/json';
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-1' }),
    err => err.reason === 'protocol_incompatible',
  );
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'protocol_incompatible',
  );

  // 4. Bare JSON 404 {} -> protocol_incompatible for ListConversations, target_unavailable for GetConversation.
  responseBody = '{}';
  contentType = 'application/json';
  await assert.rejects(
    listAntigravityConversationsDirect({ lsAddress: server.lsAddress, csrfToken: 'tok' }),
    err => err.reason === 'protocol_incompatible',
  );
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-1' }),
    err => err.reason === 'target_unavailable',
  );

  // 5. GetConversation HTTP 404 with {"code":"not_found"} -> target_unavailable.
  responseBody = JSON.stringify({ code: 'not_found', message: 'conversation not found' });
  await assert.rejects(
    getAntigravityConversationDirect({ lsAddress: server.lsAddress, csrfToken: 'tok', conversationId: 'conv-1' }),
    err => err.reason === 'target_unavailable',
  );
});

test('Live Antigravity 2.0 ListConversations/GetConversation metadata.projectId and state.updateTime normalize and sort across surfaces', async t => {
  const tokenA = 'csrf-live-v2-surface-a';
  const tokenB = 'csrf-live-v2-surface-b';
  const liveConvNewer = {
    id: '517b0bb2-1e2b-4a4a-a78a-15f65183b21e',
    metadata: {
      createTime: '2026-12-06T22:02:50.498910600Z',
      projectId: '8a2e6489-aaaa-4bbb-8ccc-111111111111',
      rootConversationId: '517b0bb2-1e2b-4a4a-a78a-15f65183b21e',
    },
    annotations: { title: 'Antigravity Support Addition' },
    state: {
      summary: 'Adding Antigravity support',
      runState: 'RUN_STATE_RUNNING',
      updateTime: '2026-12-09T13:03:26.595962800Z',
    },
  };
  const liveConvCreateFallback = {
    id: '628c1cc3-2f3c-4b5b-989b-26076294c32f',
    metadata: {
      createTime: '2026-12-08T09:15:00.000000000Z',
      projectId: '9b3f7590-bbbb-4ccc-9ddd-222222222222',
    },
    annotations: { title: 'Created Only Conversation' },
    state: { runState: 'RUN_STATE_IDLE' },
  };
  const liveConvOlder = {
    id: '739d2dd4-304d-4c6c-a9ac-371873a5d430',
    metadata: {
      createTime: '2026-12-05T10:00:00Z',
      project_id: 'ac4086a1-cccc-4ddd-aeee-333333333333',
    },
    annotations: { title: 'Older Surface Conversation' },
    state: {
      runState: 'RUN_STATE_IDLE',
      update_time: '2026-12-07T18:30:00.000000000Z',
    },
  };

  const serverA = await mockConnectServer(t, (info, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (info.url === '/product.v1.ConversationService/ListConversations') {
      res.end(JSON.stringify({ conversations: [liveConvOlder, liveConvCreateFallback] }));
      return;
    }
    if (info.url === '/product.v1.ConversationService/GetConversation') {
      const target = info.json.conversationId === liveConvCreateFallback.id ? liveConvCreateFallback : liveConvOlder;
      res.end(JSON.stringify({ conversation: target }));
      return;
    }
    res.end('{}');
  });
  const serverB = await mockConnectServer(t, (info, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (info.url === '/product.v1.ConversationService/ListConversations') {
      res.end(JSON.stringify({ conversations: [liveConvNewer] }));
      return;
    }
    if (info.url === '/product.v1.ConversationService/GetConversation') {
      res.end(JSON.stringify({ conversation: liveConvNewer }));
      return;
    }
    res.end('{}');
  });

  const directA = await listAntigravityConversationsDirect({ lsAddress: serverA.lsAddress, csrfToken: tokenA, limit: 10 });
  assert.deepEqual(directA.conversations, [
    {
      conversation_id: liveConvOlder.id,
      title: 'Older Surface Conversation',
      status: 'idle',
      project_id: 'ac4086a1-cccc-4ddd-aeee-333333333333',
      updated_at: '2026-12-07T18:30:00.000000000Z',
    },
    {
      conversation_id: liveConvCreateFallback.id,
      title: 'Created Only Conversation',
      status: 'idle',
      project_id: '9b3f7590-bbbb-4ccc-9ddd-222222222222',
      updated_at: '2026-12-08T09:15:00.000000000Z',
    },
  ]);

  const gotNewer = await getAntigravityConversationDirect({
    lsAddress: serverB.lsAddress,
    csrfToken: tokenB,
    conversationId: liveConvNewer.id,
  });
  assert.equal(gotNewer.project_id, '8a2e6489-aaaa-4bbb-8ccc-111111111111');
  assert.equal(gotNewer.updated_at, '2026-12-09T13:03:26.595962800Z');
  assert.equal(gotNewer.status, 'running');

  // Multi-surface merge sorts strictly by state.updateTime (falling back to metadata.createTime).
  const fixture = await nativeFixture(t);
  const hostA = await startAntigravityHostServer({ stateDir: fixture.stateDir, lsAddress: serverA.lsAddress, csrfToken: tokenA });
  t.after(() => hostA.close());
  const hostB = await startAntigravityHostServer({ stateDir: fixture.stateDir, lsAddress: serverB.lsAddress, csrfToken: tokenB });
  t.after(() => hostB.close());

  const merged = await listAntigravityConversations({ stateDir: fixture.stateDir, env: {}, limit: 10 });
  assert.deepEqual(
    merged.conversations.map(c => [c.conversation_id, c.project_id, c.updated_at]),
    [
      [liveConvNewer.id, '8a2e6489-aaaa-4bbb-8ccc-111111111111', '2026-12-09T13:03:26.595962800Z'],
      [liveConvCreateFallback.id, '9b3f7590-bbbb-4ccc-9ddd-222222222222', '2026-12-08T09:15:00.000000000Z'],
      [liveConvOlder.id, 'ac4086a1-cccc-4ddd-aeee-333333333333', '2026-12-07T18:30:00.000000000Z'],
    ],
  );
});

test('security M5: sendAntigravityMessageDirect scrubs OPENCODE_SERVER_PASSWORD and MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD from child env', async () => {
  let capturedEnv = null;
  const mockExecFile = (_command, _args, options, callback) => {
    capturedEnv = options.env;
    queueMicrotask(() => callback(null, JSON.stringify({ response: { sendMessage: { recipientId: 'conv-scrub-1' } } }), ''));
    return { kill() {} };
  };

  const result = await sendAntigravityMessageDirect({
    lsAddress: '127.0.0.1:44555',
    csrfToken: 'ag-csrf-secret',
    conversationId: 'conv-scrub-1',
    text: 'Hello scrubbed child',
    binary: { command: 'fake-agy', prefixArgs: ['agentapi'] },
    env: {
      PATH: 'C:\\Windows\\System32',
      OPENCODE_SERVER_PASSWORD: 'LEAK_OC_PASSWORD_1',
      MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD: 'LEAK_OC_PASSWORD_2',
      opencode_server_password: 'LEAK_OC_PASSWORD_LOWER',
      ANTIGRAVITY_CONVERSATION_ID: 'strip-conv-id',
      ANTIGRAVITY_PROJECT_ID: 'strip-proj-id',
      SAFE_KEEP_VAR: 'kept',
    },
    execFileImpl: mockExecFile,
  });

  assert.equal(result.status, 'submitted');
  assert.ok(capturedEnv);
  assert.equal(capturedEnv.OPENCODE_SERVER_PASSWORD, undefined);
  assert.equal(capturedEnv.MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD, undefined);
  assert.equal(capturedEnv.opencode_server_password, undefined);
  assert.equal(capturedEnv.ANTIGRAVITY_CONVERSATION_ID, undefined);
  assert.equal(capturedEnv.ANTIGRAVITY_PROJECT_ID, undefined);
  assert.equal(capturedEnv.ANTIGRAVITY_LS_ADDRESS, '127.0.0.1:44555');
  assert.equal(capturedEnv.ANTIGRAVITY_CSRF_TOKEN, 'ag-csrf-secret');
  assert.equal(capturedEnv.SAFE_KEEP_VAR, 'kept');
});
