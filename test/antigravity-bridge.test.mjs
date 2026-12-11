import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runAntigravityCallerHook } from '../hooks/antigravity-caller.mjs';
import { antigravityConversationId, CALLER_TTL_MS, hashAntigravityArgs, lookupAntigravityCaller, recordAntigravityCaller, resolveAntigravityCaller, TOOL_ARGS_TTL_MS } from '../lib/providers/antigravity/caller.mjs';
import { ANTIGRAVITY_PARTIAL_LIST_WARNING, ANTIGRAVITY_STALE_LIST_WARNING } from '../lib/providers/antigravity/client.mjs';
import { startAntigravityHostServer } from '../lib/providers/antigravity/host.mjs';
import { antigravityProvider } from '../lib/providers/antigravity/index.mjs';
import { getBridgeConversation } from '../lib/bridge-history.mjs';
import { executeBridgeTool } from '../lib/bridge-service.mjs';
import { readProcessStart, stopProcessProbe } from '../lib/providers/claude/process.mjs';
import { canonicalClaudeSocket } from '../lib/providers/claude/sessions.mjs';
import { publishCodexHost } from '../lib/providers/codex/host.mjs';
import { runMcpServer } from '../scripts/mcp.mjs';
import { encodeFrame, messageTool, mockPipe, nativeFixture } from './native-helpers.mjs';

const mcpScriptPath = fileURLToPath(new URL('../scripts/mcp.mjs', import.meta.url));

const fakeCliPath = fileURLToPath(new URL('./fixtures/fake-antigravity-cli.mjs', import.meta.url));
const procStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
const pidDomain = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';

const listThreadsTool = {
  name: 'list_threads',
  namespace: 'codex_app',
  inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } },
};

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function mockLsServer(t, { csrfToken, conversations }) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (req.headers['x-antigravity-csrf-token'] !== csrfToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'unauthenticated' }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: [...conversations.values()] }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const found = conversations.get(body.conversationId);
        if (!found) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'not_found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: found }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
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
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    if (!server.listening) return;
    await new Promise(resolve => server.close(resolve));
  };
  t.after(close);
  return { lsAddress: `127.0.0.1:${server.address().port}`, close };
}

async function claudeSessionFixture(t, root, cwd, { sessionId = crypto.randomUUID(), name = 'Claude Session' } = {}) {
  const registryDir = path.join(root, `claude-reg-${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(registryDir, { recursive: true });
  const pipe = await mockPipe(t);
  const record = {
    pid: process.pid,
    sessionId,
    entrypoint: 'cli',
    procStart,
    pidDomain,
    messagingSocketPath: pipe.pipePath,
    cwd,
    name,
    version: '2.1.335',
    status: 'idle',
  };
  fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify(record));
  const hash = crypto.createHash('sha256').update(canonicalClaudeSocket(pipe.pipePath)).digest('hex');
  const token = '2'.repeat(32);
  fs.writeFileSync(path.join(registryDir, `${process.pid}.${hash}.key`), JSON.stringify({
    peerToken: token,
    procStartFt: procStart,
    pidDomain,
  }));
  const processProbe = async pid => (pid === process.pid ? { start: procStart } : { missing: true });
  return { registryDir, sessionId, pipe, token, processProbe };
}

async function codexDesktopFixture(t, cwd, { threadId = `codex-${crypto.randomUUID().slice(0, 8)}`, title = 'Codex Task' } = {}) {
  const sentPrompts = [];
  const pipe = await mockPipe(t, {
    framed: true,
    onMessage(message, socket) {
      if (message.method === 'tools/list') {
        socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { tools: [messageTool, listThreadsTool] } }));
      } else if (message.method === 'tools/call' && message.params?.tool === 'list_threads') {
        socket.write(encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            success: true,
            contentItems: [{
              type: 'inputText',
              text: JSON.stringify({
                threads: [{ id: threadId, kind: 'codex', hostId: 'local', title, status: 'idle', cwd }],
              }),
            }],
          },
        }));
      } else if (message.method === 'tools/call' && message.params?.tool === 'send_message_to_thread') {
        sentPrompts.push(message.params.arguments);
        socket.write(encodeFrame({
          jsonrpc: '2.0',
          id: message.id,
          result: { success: true, contentItems: [{ type: 'inputText', text: 'sent' }] },
        }));
      }
    },
  });
  return { pipe, threadId, sentPrompts };
}

async function invokeCallerHook(payload, env, argv = []) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = '';
  stdout.setEncoding('utf8');
  stdout.on('data', chunk => { output += chunk; });
  const run = runAntigravityCallerHook({ stdin, stdout, env, argv });
  stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  await run;
  const isPreToolUse = argv.includes('--event=PreToolUse') || (payload && typeof payload === 'object' && (payload.hookEventName ?? payload.hook_event_name ?? payload.event) === 'PreToolUse');
  assert.equal(output, isPreToolUse ? '' : '{}\n');
  return output;
}

async function createInMemoryMcpClient(t, { env = {}, clientInfo = { name: 'test-client', version: '1.0.0' }, executor } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const serverDone = runMcpServer({ input, output, env, ...(executor ? { executor } : {}) });
  const pending = new Map();
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', chunk => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  let nextId = 1;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP request ${method} timed out`));
    }, 10_000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params = {}) => {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };
  t.after(async () => {
    input.end();
    await serverDone;
  });
  const initReply = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo });
  notify('notifications/initialized', {});
  return { request, initReply, close: async () => { input.end(); await serverDone; } };
}

test('list_conversations({ app: "antigravity" }) works direct and via host proxy and validates limits', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-list-test';
  const conversations = new Map([
    ['ag-1', { conversationId: 'ag-1', annotations: { title: 'First AG', projectId: 'p1' }, state: { runState: 'RUN_STATE_IDLE' }, updatedAt: '2026-12-06T00:00:00Z' }],
    ['ag-2', { conversationId: 'ag-2', annotations: { title: 'Second AG', projectId: 'p2' }, state: { runState: 'RUN_STATE_RUNNING' }, updatedAt: '2026-12-06T01:00:00Z' }],
  ]);
  const ls = await mockLsServer(t, { csrfToken, conversations });
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  // Direct mode
  const direct = await executeBridgeTool('list_conversations', { app: 'antigravity', limit: 1 }, {
    stateDir: fixture.stateDir,
    env: { ANTIGRAVITY_LS_ADDRESS: ls.lsAddress, ANTIGRAVITY_CSRF_TOKEN: csrfToken },
  });
  assert.equal(direct.app, 'antigravity');
  assert.equal(direct.conversations.length, 1);
  assert.deepEqual(direct.conversations[0], {
    id: 'ag-1',
    app: 'antigravity',
    title: 'First AG',
    status: 'idle',
    cwd: '',
    project_id: 'p1',
    updated_at: '2026-12-06T00:00:00Z',
  });
  assert.deepEqual(direct.warnings, []);

  // Host-proxy mode (caller env has NO ANTIGRAVITY_* vars)
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    binary,
  });
  t.after(() => host.close());

  const proxied = await executeBridgeTool('list_conversations', { app: 'antigravity', limit: 100 }, {
    stateDir: fixture.stateDir,
    env: {},
  });
  assert.equal(proxied.app, 'antigravity');
  assert.equal(proxied.conversations.length, 2);

  // Rejects limit: 0 and limit: 101
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'antigravity', limit: 0 }, { stateDir: fixture.stateDir, env: {} }),
    err => err.reason === 'invalid_argument',
  );
  await assert.rejects(
    executeBridgeTool('list_conversations', { app: 'antigravity', limit: 101 }, { stateDir: fixture.stateDir, env: {} }),
    err => err.reason === 'invalid_argument',
  );
});

test('Codex -> Antigravity send covers idle/running, framing, idempotency, conflict, retry_failed, 404, NUL, oversized, and rejects transport', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-codex-to-ag';
  const logFile = path.join(fixture.root, 'codex-to-ag.jsonl');
  const scenarioFile = path.join(fixture.root, 'codex-to-ag-scenario.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({ mode: 'ok', logFile }));

  const conversations = new Map([
    ['ag-idle', { conversationId: 'ag-idle', annotations: { title: 'Idle AG' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ['ag-busy', { conversationId: 'ag-busy', annotations: { title: 'Busy AG' }, state: { runState: 'RUN_STATE_RUNNING' } }],
  ]);
  const ls = await mockLsServer(t, { csrfToken, conversations });
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_SCENARIO_FILE: scenarioFile },
  });
  t.after(() => host.close());

  const codex = await codexDesktopFixture(t, fixture.cwd, { threadId: 'codex-sender-1' });
  const codexContext = {
    stateDir: fixture.stateDir,
    platform: 'win32',
    metadata: { 'openai/threadId': codex.threadId },
    env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // Rejects transport on Antigravity sends
  await assert.rejects(
    executeBridgeTool('send', { app: 'antigravity', target_id: 'ag-idle', message: 'hi', transport: 'desktop' }, codexContext),
    err => err.reason === 'invalid_argument',
  );
  assert.equal(readJsonl(logFile).length, 0);

  // Send to idle target
  const idleRes = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-idle',
    message: 'Hello idle Antigravity',
    message_id: 'msg-idle-1',
  }, codexContext);
  assert.equal(idleRes.delivery.status, 'submitted');
  assert.deepEqual(idleRes.delivery.from, { app: 'codex', id: codex.threadId });
  assert.deepEqual(idleRes.delivery.to, { app: 'antigravity', id: 'ag-idle' });
  assert.equal(idleRes.delivery.accepted_into_queue, undefined);
  assert.equal(idleRes.outcome.reason, 'submitted');
  assert.equal(idleRes.summary, 'Handed off; recipient outcome unknown.');

  const callsAfterIdle = readJsonl(logFile);
  assert.equal(callsAfterIdle.length, 1);
  assert.match(callsAfterIdle[0].content, /^<cross-session-message from-kind="codex" from-id="codex-sender-1" bridge-message="msg-idle-1">/);
  assert.match(callsAfterIdle[0].content, /Hello idle Antigravity/);
  assert.match(callsAfterIdle[0].content, /<\/cross-session-message>$/);

  // Idempotent replay with same message_id returns already_submitted without invoking CLI again
  const replayRes = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-idle',
    message: 'Hello idle Antigravity',
    message_id: 'msg-idle-1',
  }, codexContext);
  assert.equal(replayRes.outcome.reason, 'already_submitted');
  assert.equal(readJsonl(logFile).length, 1);

  // id_conflict on changed body with same message_id
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-idle',
      message: 'Different text',
      message_id: 'msg-idle-1',
    }, codexContext),
    err => err.reason === 'id_conflict' && err.outcome?.delivered === false,
  );
  assert.equal(readJsonl(logFile).length, 1);

  // Send to running target -> accepted_into_queue: true
  const busyRes = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-busy',
    message: 'Queue into busy Antigravity',
    message_id: 'msg-busy-1',
  }, codexContext);
  assert.equal(busyRes.delivery.status, 'submitted');
  assert.equal(busyRes.delivery.accepted_into_queue, true);
  assert.equal(busyRes.summary, 'Accepted into the recipient’s queue. No resend needed.');
  assert.equal(readJsonl(logFile).length, 2);

  // Pre-write dispatch failure -> recorded failed -> retry_failed: true succeeds
  fs.writeFileSync(scenarioFile, JSON.stringify({ mode: 'pre_delivery_error', logFile }));
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-idle',
      message: 'Retry me',
      message_id: 'msg-retry-1',
    }, codexContext),
    err => err.reason === 'request_rejected' && err.outcome?.delivered === false && err.outcome?.record?.status === 'failed',
  );
  assert.equal(readJsonl(logFile).length, 3);

  // Without retry_failed: true, replay refuses without firing CLI
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-idle',
      message: 'Retry me',
      message_id: 'msg-retry-1',
    }, codexContext),
    err => err.reason === 'request_rejected' && /retry_failed/.test(err.message),
  );
  assert.equal(readJsonl(logFile).length, 3);

  // Fix CLI and retry with retry_failed: true
  fs.writeFileSync(scenarioFile, JSON.stringify({ mode: 'ok', logFile }));
  const retried = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-idle',
    message: 'Retry me',
    message_id: 'msg-retry-1',
    retry_failed: true,
  }, codexContext);
  assert.equal(retried.delivery.status, 'submitted');
  assert.equal(readJsonl(logFile).length, 4);

  // 404 target fails pre-write BEFORE recording or invoking CLI
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-does-not-exist',
      message: 'Never sent',
      message_id: 'msg-404-unrecorded',
    }, codexContext),
    err => err.reason === 'target_unavailable' && err.outcome?.delivered === false,
  );
  assert.equal(readJsonl(logFile).length, 4);

  // NUL and Windows oversized fail pre-write BEFORE recording or invoking CLI
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-idle',
      message: 'bad\0nul',
      message_id: 'msg-nul-unrecorded',
    }, codexContext),
    err => err.reason === 'invalid_argument' && err.outcome?.delivered === false,
  );
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-idle',
      message: 'x'.repeat(28_100),
      message_id: 'msg-big-unrecorded',
    }, codexContext),
    err => err.reason === 'queued_message_too_long' && err.outcome?.delivered === false,
  );
  assert.equal(readJsonl(logFile).length, 4);

  const ledger = await executeBridgeTool('list_deliveries', {}, codexContext);
  const recordedIds = new Set(ledger.deliveries.map(d => d.message_id));
  assert.equal(recordedIds.has('msg-404-unrecorded'), false);
  assert.equal(recordedIds.has('msg-nul-unrecorded'), false);
  assert.equal(recordedIds.has('msg-big-unrecorded'), false);
});

test('Claude -> Antigravity delivers through TLS-PSK host proxy with zero ANTIGRAVITY_* env vars', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-claude-to-ag';
  const logFile = path.join(fixture.root, 'claude-to-ag.jsonl');
  const conversations = new Map([
    ['ag-target', { conversationId: 'ag-target', annotations: { title: 'Target AG' }, state: { runState: 'RUN_STATE_IDLE' } }],
  ]);
  const ls = await mockLsServer(t, { csrfToken, conversations });
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: logFile, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host.close());

  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const claudeContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    parentPid: process.pid,
    processProbe: claude.processProbe,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  const listed = await executeBridgeTool('list_conversations', { app: 'antigravity' }, claudeContext);
  assert.deepEqual(listed.conversations.map(c => c.id), ['ag-target']);

  const sent = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-target',
    message: 'Greetings from Claude Code',
    message_id: 'claude-msg-1',
  }, claudeContext);
  assert.equal(sent.delivery.status, 'submitted');
  assert.deepEqual(sent.delivery.from, { app: 'claude', id: claude.sessionId });
  assert.deepEqual(sent.delivery.to, { app: 'antigravity', id: 'ag-target' });

  const calls = readJsonl(logFile);
  assert.equal(calls.length, 1);
  assert.match(calls[0].content, new RegExp(`from-kind="claude" from-id="${claude.sessionId}"`));
  assert.match(calls[0].content, /Greetings from Claude Code/);
});

test('Antigravity -> Claude and Antigravity -> Codex cover _meta, PreInvocation/PreToolUse hooks, disambiguation, env, wrong_tool, and ledger isolation', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd, { name: 'Target Claude' });
  const codex = await codexDesktopFixture(t, fixture.cwd, { threadId: 'codex-target-1', title: 'Target Codex' });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipe.pipePath, threadId: codex.threadId });

  const baseAgContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    platform: 'win32',
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // List Claude conversations from Antigravity
  const claudeList = await executeBridgeTool('list_conversations', { app: 'claude' }, baseAgContext);
  assert.equal(claudeList.app, 'claude');
  assert.equal(claudeList.conversations.length, 1);
  assert.equal(claudeList.conversations[0].id, claude.sessionId);

  // (a) Caller identified via _meta
  const sentViaMeta = await executeBridgeTool('send', {
    app: 'claude',
    target_id: claude.sessionId,
    message: 'Via _meta',
    message_id: 'ag-meta-1',
  }, {
    ...baseAgContext,
    metadata: { 'com.google.antigravity/conversationId': 'ag-conv-meta' },
  });
  assert.deepEqual(sentViaMeta.delivery.from, { app: 'antigravity', id: 'ag-conv-meta' });
  assert.equal(claude.pipe.messages.at(-1).message.type, 'user');
  assert.match(claude.pipe.messages.at(-1).message.message.content, /\[From Antigravity conversation "ag-conv-meta"; bridge message "ag-meta-1"\]/);

  // (b) PreInvocation alone fails closed for send (HIGH-1); PreToolUse verifies and consumes atomically
  await invokeCallerHook(
    { hookEventName: 'PreInvocation', conversationId: 'ag-conv-hook-1', cwd: fixture.cwd },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  const hookSendArgs = {
    app: 'claude',
    target_id: claude.sessionId,
    message: 'Via PreToolUse hook',
    message_id: 'ag-hook-1',
  };
  await assert.rejects(
    executeBridgeTool('send', hookSendArgs, baseAgContext),
    err => err.reason === 'caller_unverified',
  );
  await invokeCallerHook(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-conv-hook-1',
      toolName: 'send',
      toolInput: hookSendArgs,
    },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  const sentViaHook = await executeBridgeTool('send', hookSendArgs, baseAgContext);
  assert.deepEqual(sentViaHook.delivery.from, { app: 'antigravity', id: 'ag-conv-hook-1' });
  // Replaying an un-hooked call after atomic consumption fails closed with caller_unverified
  await assert.rejects(
    executeBridgeTool('send', { ...hookSendArgs, message_id: 'ag-hook-1-replay-attempt' }, baseAgContext),
    err => err.reason === 'caller_unverified',
  );

  // Fail-closed caller_unverified when 2 distinct Antigravity conversations are simultaneously active via PreInvocation
  await invokeCallerHook(
    { hookEventName: 'PreInvocation', conversationId: 'ag-conv-hook-2', cwd: fixture.cwd },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'claude',
      target_id: claude.sessionId,
      message: 'Ambiguous caller',
      message_id: 'ag-ambiguous-1',
    }, baseAgContext),
    err => err.reason === 'caller_unverified',
  );

  // Disambiguation 1: PreToolUse argsHash uniquely identifies ag-conv-hook-2
  const disambigArgs = {
    app: 'claude',
    target_id: claude.sessionId,
    message: 'Disambiguated via PreToolUse argsHash',
    message_id: 'ag-disambig-args',
  };
  await invokeCallerHook(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-conv-hook-2',
      toolName: 'mcp__multi-agent-bridge__send',
      toolInput: disambigArgs,
    },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  const sentByArgs = await executeBridgeTool('send', disambigArgs, baseAgContext);
  assert.deepEqual(sentByArgs.delivery.from, { app: 'antigravity', id: 'ag-conv-hook-2' });

  // Disambiguation 2: PreToolUse toolCallId uniquely identifies ag-conv-hook-1
  await invokeCallerHook(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-conv-hook-1',
      toolCallId: 'tool-call-unique-99',
      toolName: 'send',
      toolInput: { app: 'claude', target_id: claude.sessionId, message: 'other' },
    },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  const sentByCallId = await executeBridgeTool('send', {
    app: 'claude',
    target_id: claude.sessionId,
    message: 'Disambiguated via toolCallId',
    message_id: 'ag-disambig-callid',
  }, {
    ...baseAgContext,
    metadata: { 'antigravity/toolCallId': 'tool-call-unique-99' },
  });
  assert.deepEqual(sentByCallId.delivery.from, { app: 'antigravity', id: 'ag-conv-hook-1' });

  // (c) Caller identified via ANTIGRAVITY_CONVERSATION_ID env var (with empty hook store in fresh stateDir)
  const envFixture = await nativeFixture(t);
  const sentViaEnv = await executeBridgeTool('send', {
    app: 'claude',
    target_id: claude.sessionId,
    message: 'Via env conversation ID',
    message_id: 'ag-env-1',
  }, {
    stateDir: envFixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    env: { ANTIGRAVITY_CONVERSATION_ID: 'ag-conv-env', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.deepEqual(sentViaEnv.delivery.from, { app: 'antigravity', id: 'ag-conv-env' });

  // Antigravity -> Codex (list_conversations + send over mock Codex Desktop pipe)
  const codexList = await executeBridgeTool('list_conversations', { app: 'codex' }, {
    ...baseAgContext,
    metadata: { 'com.google.antigravity/conversationId': 'ag-conv-meta' },
  });
  assert.equal(codexList.app, 'codex');
  assert.equal(codexList.conversations.length, 1);
  assert.equal(codexList.conversations[0].id, codex.threadId);
  assert.equal(codexList.conversations[0].source, 'desktop');

  const sentToCodex = await executeBridgeTool('send', {
    app: 'codex',
    target_id: codex.threadId,
    message: 'Hello Codex from Antigravity',
    message_id: 'ag-to-codex-1',
  }, {
    ...baseAgContext,
    metadata: { 'com.google.antigravity/conversationId': 'ag-conv-meta' },
  });
  assert.equal(sentToCodex.delivery.status, 'submitted');
  assert.deepEqual(sentToCodex.delivery.from, { app: 'antigravity', id: 'ag-conv-meta' });
  assert.deepEqual(sentToCodex.delivery.to, { app: 'codex', id: codex.threadId });
  assert.equal(codex.sentPrompts.length, 1);
  assert.match(codex.sentPrompts[0].prompt, /\[From Antigravity conversation "ag-conv-meta"; bridge message "ag-to-codex-1"\]/);
  assert.match(codex.sentPrompts[0].prompt, /Hello Codex from Antigravity/);

  // Antigravity -> Antigravity rejected with wrong_tool
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-other',
      message: 'loopback self',
    }, {
      ...baseAgContext,
      metadata: { 'com.google.antigravity/conversationId': 'ag-conv-meta' },
    }),
    err => err.reason === 'wrong_tool',
  );

  // list_deliveries for Antigravity caller + ledger isolation (antigravity:<id> vs other ag id vs same raw Codex id)
  const deliveriesMeta = await executeBridgeTool('list_deliveries', {}, {
    ...baseAgContext,
    metadata: { 'com.google.antigravity/conversationId': 'ag-conv-meta' },
  });
  assert.equal(deliveriesMeta.application, 'antigravity');
  assert.equal(deliveriesMeta.sender_id, 'ag-conv-meta');
  assert.deepEqual(deliveriesMeta.deliveries.map(d => d.message_id).sort(), ['ag-meta-1', 'ag-to-codex-1']);

  const deliveriesOtherAg = await executeBridgeTool('list_deliveries', {}, {
    ...baseAgContext,
    metadata: { 'com.google.antigravity/conversationId': 'ag-conv-empty' },
  });
  assert.equal(deliveriesOtherAg.deliveries.length, 0);

  // A Codex caller with the exact same raw ID string does NOT see antigravity:<id> ledger entries
  const deliveriesSameRawCodex = await executeBridgeTool('list_deliveries', {}, {
    stateDir: fixture.stateDir,
    metadata: { 'openai/threadId': 'ag-conv-meta' },
    env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.equal(deliveriesSameRawCodex.application, 'codex');
  assert.equal(deliveriesSameRawCodex.deliveries.length, 0);
});

test('bridge-history.mjs panel_history emits zero RECORD_INVALID warnings with valid to_antigravity records in Codex and Claude ledgers', async t => {
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-history-test';
  const logFile = path.join(fixture.root, 'history-cli.jsonl');
  const conversations = new Map([
    ['ag-peer-1', { conversationId: 'ag-peer-1', annotations: { title: 'Peer AG' }, state: { runState: 'RUN_STATE_IDLE' } }],
  ]);
  const ls = await mockLsServer(t, { csrfToken, conversations });
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };
  const host = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: logFile, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host.close());

  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const codex = await codexDesktopFixture(t, fixture.cwd, { threadId: 'codex-owner-history' });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipe.pipePath, threadId: codex.threadId });

  const codexContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    platform: 'win32',
    metadata: { 'openai/threadId': codex.threadId },
    env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };
  const claudeContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    parentPid: process.pid,
    processProbe: claude.processProbe,
    platform: 'win32',
    env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // Codex sends to Claude AND to Antigravity (both land in Codex owner ledger)
  await executeBridgeTool('send', { app: 'claude', target_id: claude.sessionId, message: 'Codex to Claude', message_id: 'hist-c2cl' }, codexContext);
  await executeBridgeTool('send', { app: 'antigravity', target_id: 'ag-peer-1', message: 'Codex to Antigravity', message_id: 'hist-c2ag' }, codexContext);

  // Claude sends to Codex AND to Antigravity (both land in Claude peer ledger)
  await executeBridgeTool('send', { app: 'codex', target_id: codex.threadId, message: 'Claude to Codex', message_id: 'hist-cl2c' }, claudeContext);
  await executeBridgeTool('send', { app: 'antigravity', target_id: 'ag-peer-1', message: 'Claude to Antigravity', message_id: 'hist-cl2ag' }, claudeContext);

  const history = await executeBridgeTool('panel_history', { session_id: claude.sessionId }, codexContext);
  assert.deepEqual(history.warnings, [], 'to_antigravity records must not trigger RECORD_INVALID warnings');
  assert.deepEqual(history.messages.map(m => m.id).sort(), ['hist-c2cl', 'hist-cl2c']);

  const directHistory = await getBridgeConversation({
    stateDir: fixture.stateDir,
    ownerThreadId: codex.threadId,
    sessionId: claude.sessionId,
  });
  assert.deepEqual(directHistory.warnings, []);
});

test('bridge_doctor covers all 4 Antigravity readiness matrices', async t => {
  // 1. Claude/Codex caller with NO Antigravity configured -> ready: true, no failing Antigravity checks
  {
    const fixture = await nativeFixture(t);
    const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
    const codex = await codexDesktopFixture(t, fixture.cwd, { threadId: 'codex-doc-1' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipe.pipePath, threadId: codex.threadId });

    const claudeDoctor = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      parentPid: process.pid,
      processProbe: claude.processProbe,
      platform: 'win32',
      env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    });
    assert.equal(claudeDoctor.application, 'claude');
    assert.equal(claudeDoctor.ready, true);
    assert.equal(claudeDoctor.checks.some(c => c.name.startsWith('antigravity_')), false);

    const codexDoctor = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      platform: 'win32',
      metadata: { 'openai/threadId': codex.threadId },
      env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    });
    assert.equal(codexDoctor.application, 'codex');
    assert.equal(codexDoctor.ready, true);
    assert.equal(codexDoctor.checks.some(c => c.name.startsWith('antigravity_')), false);
  }

  // 2. Antigravity caller with Antigravity reachable + Claude inbox ready (Codex absent) -> ready: true
  {
    const fixture = await nativeFixture(t);
    const csrfToken = 'csrf-doc-2';
    const ls = await mockLsServer(t, { csrfToken, conversations: new Map() });
    const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);

    const doc = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      platform: 'win32',
      metadata: { 'com.google.antigravity/conversationId': 'ag-doc-2' },
      env: {
        ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
        MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: process.execPath,
        MULTI_AGENT_BRIDGE_DAEMON: 'off',
      },
    });
    assert.equal(doc.application, 'antigravity');
    assert.equal(doc.ready, true);
    assert.equal(doc.checks.find(c => c.name === 'antigravity_host')?.status, 'pass');
    assert.equal(doc.checks.find(c => c.name === 'antigravity_binary')?.status, 'pass');
    assert.equal(doc.checks.find(c => c.name === 'claude_inbox')?.status, 'pass');
  }

  // 3. Antigravity caller with Antigravity reachable + Codex ready (Claude absent) -> ready: true
  {
    const fixture = await nativeFixture(t);
    const csrfToken = 'csrf-doc-3';
    const ls = await mockLsServer(t, { csrfToken, conversations: new Map() });
    const emptyRegistry = path.join(fixture.root, 'empty-claude-reg');
    fs.mkdirSync(emptyRegistry, { recursive: true });
    const codex = await codexDesktopFixture(t, fixture.cwd, { threadId: 'codex-doc-3' });
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipe.pipePath, threadId: codex.threadId });

    const doc = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: emptyRegistry,
      platform: 'win32',
      metadata: { 'com.google.antigravity/conversationId': 'ag-doc-3' },
      env: {
        ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
        MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: process.execPath,
        MULTI_AGENT_BRIDGE_DAEMON: 'off',
      },
    });
    assert.equal(doc.application, 'antigravity');
    assert.equal(doc.ready, true);
    assert.equal(doc.checks.find(c => c.name === 'antigravity_host')?.status, 'pass');
    assert.equal(doc.checks.find(c => c.name === 'codex_context')?.status, 'pass');
  }

  // 4. Antigravity caller when LS unreachable -> ready: false with actionable diagnosis
  {
    const fixture = await nativeFixture(t);
    const deadLs = await mockLsServer(t, { csrfToken: 'tok', conversations: new Map() });
    const deadAddress = deadLs.lsAddress;
    await deadLs.close();
    const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);

    const doc = await executeBridgeTool('bridge_doctor', {}, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      platform: 'win32',
      metadata: { 'com.google.antigravity/conversationId': 'ag-doc-4' },
      env: {
        ANTIGRAVITY_LS_ADDRESS: deadAddress,
        ANTIGRAVITY_CSRF_TOKEN: 'tok',
        MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: process.execPath,
        MULTI_AGENT_BRIDGE_DAEMON: 'off',
      },
    });
    assert.equal(doc.application, 'antigravity');
    assert.equal(doc.ready, false);
    assert.equal(doc.checks.find(c => c.name === 'antigravity_host')?.status, 'fail');
    assert.ok(doc.diagnosis);
    assert.equal(doc.diagnosis.reason, 'route_unavailable');
    assert.ok(doc.diagnosis.next_action.length > 10);
  }
});

test('runMcpServer enforces v2.0.0 identity, unified tool list, and claude_mod_inbox rejects Antigravity caller metadata', async t => {
  const fixture = await nativeFixture(t);
  const client = await createInMemoryMcpClient(t, {
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    clientInfo: { name: 'claude-code', version: '2.1.335' },
  });

  const expectedVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.equal(client.initReply.result.serverInfo.name, 'multi-agent-bridge');
  assert.equal(client.initReply.result.serverInfo.version, expectedVersion);

  const listed = await client.request('tools/list');
  const names = listed.result.tools.map(tool => tool.name);
  assert.ok(names.includes('list_conversations'));
  assert.ok(names.includes('send'));
  assert.ok(names.includes('list_deliveries'));
  assert.ok(names.includes('bridge_doctor'));
  assert.ok(names.includes('claude_mod_inbox'));

  // claude_mod_inbox rejects Antigravity caller metadata with access_denied
  const denied = await client.request('tools/call', {
    name: 'claude_mod_inbox',
    arguments: { action: 'take', session_id: crypto.randomUUID(), instance: crypto.randomUUID() },
    _meta: { 'com.google.antigravity/conversationId': 'ag-spoof-1' },
  });
  assert.equal(denied.result.isError, true);
  assert.equal(denied.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'access_denied');
  assert.match(denied.result.content[0].text, /Antigravity callers cannot claim a Claude receiver/i);

  // Schema rejects limit: 0 / limit: 101 at MCP validation boundary too
  const badLimit = await client.request('tools/call', {
    name: 'list_conversations',
    arguments: { app: 'antigravity', limit: 101 },
  });
  assert.equal(badLimit.result.isError, true);
  assert.equal(badLimit.result._meta['multi-agent-bridge/outcome'].outcome.reason, 'invalid_argument');
});

test('H1: Claude Code with inherited ANTIGRAVITY_LS_ADDRESS & ANTIGRAVITY_CSRF_TOKEN stays Claude, sends to Antigravity, allows claude_mod_inbox, and publishes no duplicate host', async t => {
  t.after(() => stopProcessProbe());
  const fixture = await nativeFixture(t);
  const csrfToken = 'csrf-inherited-ag';
  const logFile = path.join(fixture.root, 'h1-cli.jsonl');
  const conversations = new Map([
    ['ag-target', { conversationId: 'ag-target', annotations: { title: 'Target AG' }, state: { runState: 'RUN_STATE_IDLE' } }],
  ]);
  const ls = await mockLsServer(t, { csrfToken, conversations });
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  // 1. Subprocess scripts/mcp.mjs initialized as claude-code with inherited ANTIGRAVITY_* env (no CLAUDE_CODE_MESSAGING_SOCKET):
  //    must NOT publish antigravity-host.json, and claude_mod_inbox must succeed for its registered Claude parent.
  const realStart = await readProcessStart(process.pid);
  assert.ok(realStart?.start, 'readProcessStart must resolve current process');
  const realRegistry = path.join(fixture.root, 'real-claude-reg');
  fs.mkdirSync(realRegistry, { recursive: true });
  const claudePipe = await mockPipe(t);
  const claudeSessionId = crypto.randomUUID();
  fs.writeFileSync(path.join(realRegistry, `${process.pid}.json`), JSON.stringify({
    pid: process.pid,
    sessionId: claudeSessionId,
    entrypoint: 'cli',
    procStart: realStart.start,
    pidDomain,
    messagingSocketPath: claudePipe.pipePath,
    cwd: fixture.cwd,
    name: 'Claude In AG Terminal',
    version: '2.1.335',
    status: 'idle',
  }));
  const keyHash = crypto.createHash('sha256').update(canonicalClaudeSocket(claudePipe.pipePath)).digest('hex');
  fs.writeFileSync(path.join(realRegistry, `${process.pid}.${keyHash}.key`), JSON.stringify({
    peerToken: '4'.repeat(32),
    procStartFt: realStart.start,
    pidDomain,
  }));

  const spawnMcp = async clientInfo => {
    const childEnv = { ...process.env };
    for (const key of Object.keys(childEnv)) {
      if (key.startsWith('ANTIGRAVITY_') || key.startsWith('MULTI_AGENT_BRIDGE_') || key.startsWith('CLAUDE_CODE_MESSAGING_') ||
          key === 'CODEX_APP_TOOLS_PIPE_PATH' || key === 'CODEX_THREAD_ID') {
        delete childEnv[key];
      }
    }
    Object.assign(childEnv, {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: realRegistry,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
      ANTIGRAVITY_LS_ADDRESS: ls.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken,
    });
    const child = spawn(process.execPath, [mcpScriptPath], {
      cwd: fixture.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const pending = new Map();
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const resolve = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
    let nextId = 1;
    const req = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout on ${method}`)); }, 15_000);
      pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    const close = () => new Promise(resolve => {
      child.once('close', resolve);
      child.stdin.end();
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    await req('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    return { req, close };
  };

  // (a) clientInfo = claude-code: no antigravity-host.json published, claude_mod_inbox succeeds!
  const claudeMcp = await spawnMcp({ name: 'claude-code', version: '2.1.335' });
  const hostFile = path.join(fixture.stateDir, 'antigravity-host.json');
  assert.equal(fs.existsSync(hostFile), false, 'Claude MCP server must not publish antigravity-host.json from inherited env');

  const modInstance = crypto.randomUUID();
  const modClose = await claudeMcp.req('tools/call', {
    name: 'claude_mod_inbox',
    arguments: { action: 'close', session_id: claudeSessionId, instance: modInstance },
    _meta: { 'claudecode/toolUseId': 'toolu_plugin_h1_test' },
  });
  assert.equal(modClose.result.isError, undefined, `claude_mod_inbox failed: ${JSON.stringify(modClose.result)}`);
  await claudeMcp.close();

  // (b) Generic clientInfo with registered <ppid>.json also refuses to publish duplicate antigravity-host.json.
  const parentMatchedMcp = await spawnMcp({ name: 'generic-client', version: '1.0.0' });
  assert.equal(fs.existsSync(hostFile), false, 'MCP server with registered Claude parent PID must not publish antigravity-host.json');
  await parentMatchedMcp.close();

  // 2. Now start a real Antigravity host and verify Claude (both via claudeClient:true AND via registered <parentPid>.json
  //    without CLAUDE_CODE_MESSAGING_SOCKET) stays identified as Claude and delivers through the real agHost & fake CLI.
  const inheritedLs = await mockLsServer(t, { csrfToken: 'csrf-inherited-surface', conversations: new Map() });
  const agHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls.lsAddress,
    csrfToken,
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: logFile, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => agHost.close());

  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const inheritedEnv = {
    ANTIGRAVITY_LS_ADDRESS: inheritedLs.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-inherited-surface',
    MULTI_AGENT_BRIDGE_DAEMON: 'off',
  };

  for (const [label, extraContext] of [
    ['claudeClient:true', { claudeClient: true }],
    ['registered <ppid>.json', {}],
  ]) {
    const sent = await executeBridgeTool('send', {
      app: 'antigravity',
      target_id: 'ag-target',
      message: `Hello from Claude (${label})`,
      message_id: `h1-${label.replace(/[^a-z0-9]/gi, '-')}`,
    }, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      parentPid: process.pid,
      processProbe: claude.processProbe,
      env: inheritedEnv,
      ...extraContext,
    });
    assert.equal(sent.delivery.status, 'submitted', label);
    assert.deepEqual(sent.delivery.from, { app: 'claude', id: claude.sessionId }, label);
    assert.deepEqual(sent.delivery.to, { app: 'antigravity', id: 'ag-target' }, label);
  }
  const deliveredCalls = readJsonl(logFile);
  assert.equal(deliveredCalls.length, 2, 'real agHost + fake CLI must receive both Claude sends');
  assert.match(deliveredCalls[0].content, /Hello from Claude \(claudeClient:true\)/);
  assert.match(deliveredCalls[1].content, /Hello from Claude \(registered <ppid>\.json\)/);
});

test('H2: cross-conversation PreToolUse + PreInvocation fails closed with caller_unverified; empty-arg PreToolUse hashes {} and matches', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const baseAgContext = {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    processProbe: claude.processProbe,
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // Record PreInvocation for conv-A and an unrelated PreToolUse for conv-B.
  await invokeCallerHook(
    { hookEventName: 'PreInvocation', conversationId: 'conv-A', cwd: fixture.cwd },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  await invokeCallerHook(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-B',
      toolName: 'mcp__multi-agent-bridge__send',
      toolInput: { app: 'claude', target_id: claude.sessionId, message: 'other message' },
    },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );

  // An unmatched send MUST fail closed with caller_unverified rather than picking conv-A from PreInvocation alone.
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'claude',
      target_id: claude.sessionId,
      message: 'unmatched message',
      message_id: 'h2-ambiguous',
    }, baseAgContext),
    err => err.reason === 'caller_unverified',
  );

  // Empty-arg PreToolUse for list_deliveries and bridge_doctor hashes `{}` and disambiguates conv-B cleanly!
  await invokeCallerHook(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-B',
      toolName: 'mcp__multi-agent-bridge__list_deliveries',
    },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  const deliveries = await executeBridgeTool('list_deliveries', {}, baseAgContext);
  assert.equal(deliveries.application, 'antigravity');
  assert.equal(deliveries.sender_id, 'conv-B');

  await invokeCallerHook(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-A',
      toolName: 'mcp__multi-agent-bridge__bridge_doctor',
      toolInput: '',
    },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  const doc = await executeBridgeTool('bridge_doctor', {}, {
    ...baseAgContext,
    antigravity: { probe: async () => ({ configured: true, reachable: true, mode: 'direct', binaryAvailable: true, detail: 'ok' }) },
  });
  assert.equal(doc.application, 'antigravity');
  assert.equal(doc.checks.find(c => c.name === 'caller')?.status, 'pass');
});

test('H4: 190-char Antigravity conversation ID sends cleanly to Claude with senderLabel.length <= 200 and no broken surrogate/escape', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);

  // Test both plain 190-char ID and one with quotes/Unicode surrogate pairs right across the truncation boundary.
  const longPlainId = `ag-${'x'.repeat(187)}`;
  assert.equal(longPlainId.length, 190);
  const boundaryTrickyId = `ag-${'a'.repeat(170)}🦊"<\u202e>end`;

  for (const [index, convId] of [longPlainId, boundaryTrickyId].entries()) {
    const sent = await executeBridgeTool('send', {
      app: 'claude',
      target_id: claude.sessionId,
      message: `Long sender ID test ${index}`,
      message_id: `h4-long-${index}`,
    }, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      processProbe: claude.processProbe,
      metadata: { 'com.google.antigravity/conversationId': convId },
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    });
    assert.equal(sent.delivery.status, 'submitted');
    assert.deepEqual(sent.delivery.from, { app: 'antigravity', id: convId });

    const delivered = claude.pipe.messages.at(-1).message;
    assert.equal(delivered.type, 'user');
    assert.ok(delivered.from.length <= 200, `senderLabel exceeded 200 units: ${delivered.from.length}`);
    assert.equal(delivered.from.isWellFormed(), true, 'senderLabel must not split a UTF-16 surrogate pair');
    assert.equal(delivered.from.endsWith('\\'), false, 'senderLabel must not end with a dangling backslash escape');
    assert.doesNotMatch(delivered.from, /\\u[0-9a-fA-F]{0,3}$/, 'senderLabel must not split a \\uXXXX escape');
  }
});

test('M3 + L6a: leading hyphen and >500-byte Antigravity caller IDs are rejected cleanly while 500-byte IDs are accepted', async t => {
  const fixture = await nativeFixture(t);

  for (const badId of ['-leading-dash', '--title=evil', 'a'.repeat(501), 'é'.repeat(251)]) {
    assert.throws(
      () => antigravityConversationId({ 'com.google.antigravity/conversationId': badId }),
      err => err.reason === 'caller_invalid',
      `expected caller_invalid in _meta for ${badId.slice(0, 20)}`,
    );
    assert.throws(
      () => recordAntigravityCaller({ stateDir: fixture.stateDir, conversationId: badId }),
      err => err.reason === 'caller_invalid',
      `expected caller_invalid in recordAntigravityCaller for ${badId.slice(0, 20)}`,
    );
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        env: { ANTIGRAVITY_CONVERSATION_ID: badId },
      }),
      err => err.reason === 'caller_invalid',
      `expected caller_invalid in env for ${badId.slice(0, 20)}`,
    );
  }

  // Leading hyphen target_id is also rejected in send({ app: 'antigravity' }).
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  await assert.rejects(
    executeBridgeTool('send', {
      app: 'antigravity',
      target_id: '--flag-injection',
      message: 'nope',
    }, {
      stateDir: fixture.stateDir,
      registryDir: claude.registryDir,
      parentPid: process.pid,
      processProbe: claude.processProbe,
      env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    }),
    err => err.reason === 'invalid_argument',
  );

  // Exact 500-byte ID is accepted and fits inside ownerId's 512-byte cap with the 'antigravity:' prefix.
  const exact500 = 'a'.repeat(500);
  const resolved = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    metadata: { 'com.google.antigravity/conversationId': exact500 },
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
  });
  assert.equal(resolved.conversationId, exact500);
});

test('3-surface lsKey merge via executeBridgeTool merges listings and routes send across 404 to the owning LS', async t => {
  const fixture = await nativeFixture(t);
  const appLog = path.join(fixture.root, 'bridge-app.jsonl');
  const ideLog = path.join(fixture.root, 'bridge-ide.jsonl');
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  const appLs = await mockLsServer(t, {
    csrfToken: 'csrf-app-ls',
    conversations: new Map([
      ['ag-app-1', { conversationId: 'ag-app-1', annotations: { title: 'App Chat' }, state: { runState: 'RUN_STATE_IDLE' } }],
    ]),
  });
  const ideLs = await mockLsServer(t, {
    csrfToken: 'csrf-ide-ls',
    conversations: new Map([
      ['ag-ide-1', { conversationId: 'ag-ide-1', annotations: { title: 'IDE Chat' }, state: { runState: 'RUN_STATE_RUNNING' } }],
    ]),
  });

  const appHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: appLs.lsAddress,
    csrfToken: 'csrf-app-ls',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: appLog, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => appHost.close());

  await delay(25);
  const ideHost = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ideLs.lsAddress,
    csrfToken: 'csrf-ide-ls',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: ideLog, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => ideHost.close());

  const codex = await codexDesktopFixture(t, fixture.cwd, { threadId: 'codex-3surface' });
  const codexContext = {
    stateDir: fixture.stateDir,
    platform: 'win32',
    metadata: { 'openai/threadId': codex.threadId },
    env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  };

  // list_conversations merges both App LS and IDE LS conversations.
  const listed = await executeBridgeTool('list_conversations', { app: 'antigravity' }, codexContext);
  assert.deepEqual(listed.conversations.map(c => c.id).sort(), ['ag-app-1', 'ag-ide-1']);

  // Host 1 (newest = ideHost) returns 404 for ag-app-1 -> bridge routes send to appHost cleanly!
  const sentToApp = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-app-1',
    message: 'Routed to older App LS',
    message_id: '3surface-app-1',
  }, codexContext);
  assert.equal(sentToApp.delivery.status, 'submitted');
  assert.equal(readJsonl(appLog).length, 1);
  assert.equal(readJsonl(ideLog).length, 0);

  // Send to ag-ide-1 routes to ideHost cleanly!
  const sentToIde = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-ide-1',
    message: 'Routed to IDE LS',
    message_id: '3surface-ide-1',
  }, codexContext);
  assert.equal(sentToIde.delivery.status, 'submitted');
  assert.equal(sentToIde.delivery.accepted_into_queue, true);
  assert.equal(readJsonl(ideLog).length, 1);
});

test('2A-H2 / 2A-M4 / 2A-H3: hook conflict with env across all modes, duplicate toolCallId, and lock-free bounded caller directory', async t => {
  // 2A-H2 + HIGH-1: Hook conflict with explicit ANTIGRAVITY_CONVERSATION_ID fails closed across session, toolCallId, and toolArgs.
  {
    const fixture = await nativeFixture(t);
    await invokeCallerHook(
      { hookEventName: 'PreInvocation', conversationId: 'conv-surface-hook', cwd: fixture.cwd },
      { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
    );

    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-surface-env' },
        toolName: 'send',
        args: { app: 'claude', target_id: 'c1', message: 'hi' },
      }),
      err => err.reason === 'caller_unverified' && err.application === 'antigravity',
    );

    // Matching session hook and env succeeds cleanly.
    const same = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-surface-hook' },
      toolName: 'send',
      args: { app: 'claude', target_id: 'c1', message: 'hi' },
    });
    assert.equal(same.conversationId, 'conv-surface-hook');
    assert.equal(same.source, 'env');

    // Conflicting PreToolUse toolCallId or toolArgs also fails closed against ANTIGRAVITY_CONVERSATION_ID (HIGH-1).
    const exactArgs = { app: 'claude', target_id: 'c1', message: 'exact match' };
    await invokeCallerHook(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-surface-hook',
        toolCallId: 'tc-exact-1',
        toolName: 'multi-agent-bridge__send',
        toolInput: exactArgs,
      },
      { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
    );
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        metadata: { 'antigravity/toolCallId': 'tc-exact-1' },
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-surface-env' },
        toolName: 'send',
        args: { app: 'claude', target_id: 'c1', message: 'other' },
      }),
      err => err.reason === 'caller_unverified' && err.application === 'antigravity',
    );

    await invokeCallerHook(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-surface-hook',
        toolCallId: 'tc-exact-2',
        toolName: 'multi-agent-bridge__send',
        toolInput: exactArgs,
      },
      { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
    );
    await assert.rejects(
      resolveAntigravityCaller({
        stateDir: fixture.stateDir,
        env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-surface-env' },
        toolName: 'send',
        args: exactArgs,
      }),
      err => err.reason === 'caller_unverified' && err.application === 'antigravity',
    );

    // Matching ANTIGRAVITY_CONVERSATION_ID with PreToolUse succeeds and consumes atomically.
    await invokeCallerHook(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-surface-hook',
        toolCallId: 'tc-exact-3',
        toolName: 'multi-agent-bridge__send',
        toolInput: exactArgs,
      },
      { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
    );
    const matched = await resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      metadata: { 'antigravity/toolCallId': 'tc-exact-3' },
      env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', ANTIGRAVITY_CONVERSATION_ID: 'conv-surface-hook' },
      toolName: 'send',
      args: exactArgs,
    });
    assert.equal(matched.conversationId, 'conv-surface-hook');
    assert.equal(matched.source, 'hook');
  }

  // 2A-M4: Same toolCallId recorded by two distinct conversations retains both and fails closed with caller_unverified.
  {
    const fixture = await nativeFixture(t);
    const now = Date.now();
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'conv-alpha',
      toolCallId: 'shared-call-id-7',
      toolName: 'send',
      event: 'PreToolUse',
      now,
    });
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'conv-beta',
      toolCallId: 'shared-call-id-7',
      toolName: 'send',
      event: 'PreToolUse',
      now: now + 1,
    });

    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    const storedEntries = fs.readdirSync(callersDir)
      .filter(name => name.startsWith('ptu-') && name.endsWith('.json'))
      .map(name => JSON.parse(fs.readFileSync(path.join(callersDir, name), 'utf8')));
    assert.deepEqual(
      storedEntries.filter(e => e.toolCallId === 'shared-call-id-7').map(e => e.conversationId).sort(),
      ['conv-alpha', 'conv-beta'],
    );
    assert.throws(
      () => lookupAntigravityCaller({ stateDir: fixture.stateDir, toolCallId: 'shared-call-id-7', now: now + 2 }),
      err => err.reason === 'caller_unverified' && err.application === 'antigravity',
    );
  }

  // 2A-H3 + C2: Lock-free antigravity-callers/ caps ptu-* per conversation (<=16) and globally (<=64),
  // keeps each file bounded, never creates state.lock, and never lets one noisy conversation evict another's ses-*.json.
  {
    const fixture = await nativeFixture(t);
    const baseNow = Date.now();
    const hugeCwd = `/workspace/${'d'.repeat(1000)}`;
    const hash = 'a'.repeat(64);
    recordAntigravityCaller({
      stateDir: fixture.stateDir,
      conversationId: 'quiet-conversation-preserved',
      cwd: hugeCwd,
      event: 'PreInvocation',
      now: baseNow - 10,
    });
    for (let i = 0; i < 70; i++) {
      const convId = `conv-${String(i).padStart(2, '0')}-${'x'.repeat(470)}`;
      recordAntigravityCaller({
        stateDir: fixture.stateDir,
        conversationId: convId,
        toolCallId: `tc-${String(i).padStart(2, '0')}-${'y'.repeat(240)}`,
        toolName: 'send',
        argsHash: hash,
        cwd: hugeCwd,
        event: 'PreToolUse',
        now: baseNow + i,
      });
    }
    assert.equal(fs.existsSync(path.join(fixture.stateDir, 'state.lock')), false, 'lock-free caller store must never create state.lock');
    const callersDir = path.join(fixture.stateDir, 'antigravity-callers');
    const files = fs.readdirSync(callersDir);
    const ptuFiles = files.filter(name => name.startsWith('ptu-') && name.endsWith('.json'));
    const sesFiles = files.filter(name => name.startsWith('ses-') && name.endsWith('.json'));
    assert.ok(ptuFiles.length <= 64 && ptuFiles.length > 0, `expected 1..64 ptu-* files, got ${ptuFiles.length}`);
    assert.equal(sesFiles.length, 1, 'quiet conversation ses-*.json must survive noisy PreToolUse churn');
    assert.equal(JSON.parse(fs.readFileSync(path.join(callersDir, sesFiles[0]), 'utf8')).conversationId, 'quiet-conversation-preserved');

    const latestMatch = lookupAntigravityCaller({
      stateDir: fixture.stateDir,
      toolCallId: `tc-69-${'y'.repeat(240)}`,
      now: baseNow + 100,
    });
    assert.equal(latestMatch?.match, 'toolCallId');
    assert.equal(latestMatch?.conversationId, `conv-69-${'x'.repeat(470)}`);
    // Atomic single-use: second lookup with same toolCallId must not reuse the consumed file.
    const secondMatch = lookupAntigravityCaller({
      stateDir: fixture.stateDir,
      toolCallId: `tc-69-${'y'.repeat(240)}`,
      now: baseNow + 101,
      allowSessionFallback: false,
    });
    assert.equal(secondMatch, null);
  }
});

test('2A-M5: Antigravity caller_unverified in bridge_doctor does not corrupt claude_inbox check or leak Claude prose', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const emptyRegistry = path.join(fixture.root, 'empty-claude-reg-m5');
  fs.mkdirSync(emptyRegistry, { recursive: true });

  // Seed two active Antigravity conversations so caller identification returns caller_unverified.
  await invokeCallerHook(
    { hookEventName: 'PreInvocation', conversationId: 'ag-m5-a', cwd: fixture.cwd },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );
  await invokeCallerHook(
    { hookEventName: 'PreInvocation', conversationId: 'ag-m5-b', cwd: fixture.cwd },
    { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir },
  );

  // 1. With a live Claude session registered (even matching parentPid), claude_inbox stays 'pass' (not skipped/corrupted).
  const docLiveClaude = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    parentPid: process.pid,
    processProbe: claude.processProbe,
    platform: 'win32',
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity: { probe: async () => ({ configured: true, reachable: true, mode: 'direct', binaryAvailable: true, detail: 'ok' }) },
  });
  assert.equal(docLiveClaude.application, 'antigravity');
  assert.equal(docLiveClaude.checks.find(c => c.name === 'caller')?.status, 'warning');
  assert.equal(docLiveClaude.checks.find(c => c.name === 'claude_inbox')?.status, 'pass');
  assert.match(docLiveClaude.checks.find(c => c.name === 'platform')?.detail, /Claude Code, Codex, Google Antigravity, and OpenCode/);

  // 2. With NO Claude sessions registered, claude_inbox is 'fail' (target_unavailable), NOT 'warning' (target_unverified).
  const docNoClaude = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: fixture.stateDir,
    registryDir: emptyRegistry,
    platform: 'win32',
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity: { probe: async () => ({ configured: true, reachable: true, mode: 'direct', binaryAvailable: true, detail: 'ok' }) },
  });
  assert.equal(docNoClaude.application, 'antigravity');
  assert.equal(docNoClaude.checks.find(c => c.name === 'caller')?.status, 'warning');
  assert.equal(docNoClaude.checks.find(c => c.name === 'claude_inbox')?.status, 'fail');
  assert.equal(docNoClaude.issues.find(i => i.check === 'claude_inbox')?.reason, 'target_unavailable');

  // 3. Corrupted antigravity-callers directory (file instead of directory -> state_unavailable) gives Antigravity-specific next_action.
  const badStateFixture = await nativeFixture(t);
  fs.mkdirSync(badStateFixture.stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(badStateFixture.stateDir, 'antigravity-callers'), '{not-a-dir');
  const docBadStore = await executeBridgeTool('bridge_doctor', {}, {
    stateDir: badStateFixture.stateDir,
    registryDir: emptyRegistry,
    platform: 'win32',
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity', MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    antigravity: { probe: async () => ({ configured: true, reachable: true, mode: 'direct', binaryAvailable: true, detail: 'ok' }) },
  });
  assert.equal(docBadStore.application, 'antigravity');
  assert.equal(docBadStore.diagnosis?.reason, 'state_unavailable');
  assert.match(docBadStore.diagnosis?.next_action ?? '', /Antigravity caller correlation store/i);
  assert.doesNotMatch(docBadStore.diagnosis?.next_action ?? '', /Claude session registry/i);
});

test('Live Antigravity PreToolUse call_mcp_tool unwrapping ignores unrelated servers and matches bridge tool args', async t => {
  const fixture = await nativeFixture(t);
  const hookEnv = { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir };
  const callersDir = path.join(fixture.stateDir, 'antigravity-callers');

  // Unrelated MCP servers, spoofed *_multi-agent-bridge suffixes, missing ServerName, and non-bridge tools emit empty stdout "" and write NOTHING.
  for (const payload of [
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-1',
      toolCall: {
        id: 'call_unrelated_1',
        name: 'call_mcp_tool',
        args: { ServerName: 'github_github', ToolName: 'list_issues', Arguments: { repo: 'foo/bar' } },
      },
    },
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-2',
      toolCall: {
        id: 'call_unrelated_2',
        name: 'call_mcp_tool',
        args: { serverName: 'other-multi-agent-bridge', toolName: 'send', arguments: { app: 'claude' } },
      },
    },
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-evil-suffix',
      toolCall: {
        id: 'call_evil_suffix',
        name: 'call_mcp_tool',
        args: { ServerName: 'evil_multi-agent-bridge', ToolName: 'send', Arguments: { app: 'claude' } },
      },
    },
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-missing-server',
      toolCall: {
        id: 'call_missing_server',
        name: 'call_mcp_tool',
        args: { ToolName: 'list_deliveries', Arguments: {} },
      },
    },
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-nonbridge-tool',
      toolCall: {
        id: 'call_nonbridge_tool',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'delete_everything', Arguments: {} },
      },
    },
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-direct-evil',
      toolCall: {
        id: 'call_direct_evil',
        name: 'evil__send',
        args: { app: 'claude' },
      },
    },
    {
      hookEventName: 'PreToolUse',
      conversationId: 'ag-noise-3',
      toolCall: {
        id: 'call_missing_tool',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge_multi-agent-bridge', Arguments: {} },
      },
    },
  ]) {
    await invokeCallerHook(payload, hookEnv);
  }
  assert.equal(fs.existsSync(callersDir), false, 'unrelated or malformed call_mcp_tool calls must not write callers store');

  // Seed two active conversations so caller resolution requires exact PreToolUse disambiguation.
  await invokeCallerHook({ hookEventName: 'PreInvocation', conversationId: 'ag-conv-1', cwd: fixture.cwd }, hookEnv);
  await invokeCallerHook({ hookEventName: 'PreInvocation', conversationId: 'ag-conv-2', cwd: fixture.cwd }, hookEnv);

  // Exact live Antigravity 2.0 PreToolUse call_mcp_tool payload unwraps ServerName/ToolName/Arguments.
  const sendArgs = { app: 'codex', target_id: 'codex-thread-42', message: 'Hello via call_mcp_tool' };
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-2',
    toolCall: {
      id: 'call_5267353022856026277',
      name: 'call_mcp_tool',
      args: {
        ServerName: 'multi-agent-bridge_multi-agent-bridge',
        ToolName: 'send',
        Arguments: sendArgs,
      },
    },
  }, hookEnv);

  const ptuFilesAfterSend = fs.readdirSync(callersDir).filter(name => name.startsWith('ptu-') && name.endsWith('.json'));
  assert.equal(ptuFilesAfterSend.length, 1);
  const storedAfterSend = JSON.parse(fs.readFileSync(path.join(callersDir, ptuFilesAfterSend[0]), 'utf8'));
  assert.equal(storedAfterSend.toolName, 'send');
  assert.equal(storedAfterSend.toolCallId, 'call_5267353022856026277');
  assert.equal(storedAfterSend.conversationId, 'ag-conv-2');

  const resolvedSend = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    env: {},
    antigravityClient: true,
    toolName: 'send',
    args: sendArgs,
  });
  assert.equal(resolvedSend.conversationId, 'ag-conv-2');
  assert.equal(resolvedSend.source, 'hook');

  // Without antigravityClient / MULTI_AGENT_BRIDGE_CLIENT / ANTIGRAVITY_LS_ADDRESS, hook store is NOT consulted.
  await assert.rejects(
    resolveAntigravityCaller({
      stateDir: fixture.stateDir,
      env: {},
      toolName: 'send',
      args: sendArgs,
    }),
    err => err.reason === 'caller_invalid',
  );

  // Exact ServerName "multi-agent-bridge" + omitted/null/whitespace Arguments hashes `{}` to match list_deliveries({}).
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-1',
    toolCall: {
      id: 'call_empty_args',
      name: 'call_mcp_tool',
      args: { serverName: 'multi-agent-bridge', toolName: 'list_deliveries', arguments: '   ' },
    },
  }, hookEnv);
  const resolvedEmpty = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    env: {},
    antigravityClient: true,
    toolName: 'list_deliveries',
    args: {},
  });
  assert.equal(resolvedEmpty.conversationId, 'ag-conv-1');

  // Non-wrapped direct PreToolUse payload still works.
  const directArgs = { app: 'claude', target_id: 'c-direct', message: 'direct payload' };
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-conv-1',
    toolCall: { id: 'call_direct_1', name: 'send', args: directArgs },
  }, hookEnv);
  const resolvedDirect = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    env: {},
    antigravityClient: true,
    toolName: 'send',
    args: directArgs,
  });
  assert.equal(resolvedDirect.conversationId, 'ag-conv-1');
});

test('runMcpServer handles pre-init server/discover -> -32601 and detects antigravity-client clientInfo without MULTI_AGENT_BRIDGE_CLIENT', async t => {
  const fixture = await nativeFixture(t);
  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);

  const input = new PassThrough();
  const output = new PassThrough();
  const serverDone = runMcpServer({
    input,
    output,
    env: {
      MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir,
      MULTI_AGENT_BRIDGE_REGISTRY_DIR: claude.registryDir,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
    },
  });
  t.after(async () => {
    input.end();
    await serverDone;
  });

  const pending = new Map();
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', chunk => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  let nextId = 1;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout on ${method}`)); }, 10_000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params = {}) => {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  // 1. Pre-init server/discover returns clean JSON-RPC -32601 (Method not found.)
  const discover = await request('server/discover', {});
  assert.equal(discover.error?.code, -32601);
  assert.equal(discover.error?.message, 'Method not found.');

  // 2. Other pre-init requests still return -32000
  const preInitList = await request('tools/list', {});
  assert.equal(preInitList.error?.code, -32000);

  // 3. Initialize with live Antigravity clientInfo (NO MULTI_AGENT_BRIDGE_CLIENT, NO ANTIGRAVITY_* env!)
  const initReply = await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
  });
  assert.equal(initReply.error, undefined, JSON.stringify(initReply.error));
  notify('notifications/initialized', {});

  // 4. claude_mod_inbox is not exposed to antigravity-client
  const toolsList = await request('tools/list', {});
  assert.equal(toolsList.result.tools.some(tool => tool.name === 'claude_mod_inbox'), false);

  // 5. Record caller via PreToolUse (call_mcp_tool) hooks -> list_deliveries and bridge_doctor identify Antigravity cleanly
  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-clientinfo-conv',
    toolCall: {
      id: 'call_doc_1',
      name: 'call_mcp_tool',
      args: { ServerName: 'multi-agent-bridge_multi-agent-bridge', ToolName: 'list_deliveries' },
    },
  }, { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir });

  const deliveries = await request('tools/call', { name: 'list_deliveries', arguments: {} });
  assert.equal(deliveries.result.isError, undefined, JSON.stringify(deliveries.result));
  assert.equal(deliveries.result.structuredContent.application, 'antigravity');
  assert.equal(deliveries.result.structuredContent.sender_id, 'ag-clientinfo-conv');

  await invokeCallerHook({
    hookEventName: 'PreToolUse',
    conversationId: 'ag-clientinfo-conv',
    toolCall: {
      id: 'call_doc_2',
      name: 'call_mcp_tool',
      args: { ServerName: 'multi-agent-bridge_multi-agent-bridge', ToolName: 'bridge_doctor' },
    },
  }, { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir });

  const doctor = await request('tools/call', { name: 'bridge_doctor', arguments: {} });
  assert.equal(doctor.result.isError, undefined, JSON.stringify(doctor.result));
  assert.equal(doctor.result.structuredContent.application, 'antigravity');
  assert.equal(doctor.result.structuredContent.ready, false);
  assert.equal(doctor.result.structuredContent.diagnosis?.reason, 'route_unavailable');
  assert.match(doctor.result.structuredContent.diagnosis?.next_action ?? '', /multi-agent-bridge-host.*config\.json/i);
  assert.match(doctor.result.structuredContent.diagnosis?.next_action ?? '', /antigravity-host\.mjs/i);
  assert.doesNotMatch(doctor.result.structuredContent.diagnosis?.next_action ?? '', /Automations/i);
});

test('PreToolUse hook emits empty stdout "" across normal, ignored, malformed, oversized, and unsafe NODE_DEBUG paths while SessionStart/PreInvocation emit "{}\\n"', async t => {
  const fixture = await nativeFixture(t);
  const hookEnv = { MULTI_AGENT_BRIDGE_STATE_DIR: fixture.stateDir };

  // SessionStart and PreInvocation still emit "{}\n"
  assert.equal(await invokeCallerHook({ hookEventName: 'SessionStart', conversationId: 'ag-evt-1' }, hookEnv), '{}\n');
  assert.equal(await invokeCallerHook({ hookEventName: 'PreInvocation', conversationId: 'ag-evt-1' }, hookEnv), '{}\n');

  // PreToolUse with --event=PreToolUse emits "" on normal call, malformed JSON, oversized stdin, and unsafe NODE_DEBUG!
  assert.equal(
    await invokeCallerHook({
      hookEventName: 'PreToolUse',
      conversationId: 'ag-evt-1',
      toolCall: { id: 'tc-empty-out', name: 'call_mcp_tool', args: { ServerName: 'multi-agent-bridge', ToolName: 'bridge_doctor', Arguments: {} } },
    }, hookEnv, ['--event=PreToolUse']),
    '',
  );
  assert.equal(await invokeCallerHook('{not valid json', hookEnv, ['--event=PreToolUse']), '');
  assert.equal(await invokeCallerHook('x'.repeat(2 * 1024 * 1024 + 64), hookEnv, ['--event=PreToolUse']), '');
  assert.equal(
    await invokeCallerHook({
      hookEventName: 'PreToolUse',
      conversationId: 'ag-evt-debug',
      toolCall: { id: 'tc-debug', name: 'call_mcp_tool', args: { ServerName: 'multi-agent-bridge', ToolName: 'send', Arguments: {} } },
    }, { ...hookEnv, NODE_DEBUG: 'http' }, ['--event=PreToolUse']),
    '',
  );

  // PreToolUse WITHOUT --event=PreToolUse still detects payload event and emits "", even when conversationId is missing.
  assert.equal(await invokeCallerHook({ hookEventName: 'PreToolUse' }, hookEnv), '');

  // Unsafe NODE_DEBUG on PreInvocation (without --event=PreToolUse) still emits "{}\n".
  assert.equal(
    await invokeCallerHook({ hookEventName: 'PreInvocation', conversationId: 'ag-evt-debug-2' }, { ...hookEnv, NODE_DEBUG: 'net' }),
    '{}\n',
  );
});

test('Wave 1B: deliver() avoids redundant GetConversation hops via resolveAntigravityTarget + preferredHost, and listPanelCatalog whitelists partial/stale warnings', async t => {
  const fixture = await nativeFixture(t);
  const log1 = path.join(fixture.root, 'deliver-1.jsonl');
  const log2 = path.join(fixture.root, 'deliver-2.jsonl');
  const binary = { command: process.execPath, prefixArgs: [fakeCliPath, 'agentapi'] };

  let ls1Gets = 0;
  let ls2Gets = 0;
  const makeCountingLs = async (token, convs, onGet) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        if (req.headers['x-antigravity-csrf-token'] !== token) {
          res.writeHead(401).end(JSON.stringify({ code: 'unauthenticated' }));
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (req.url === '/product.v1.ConversationService/GetConversation') {
          onGet();
          const found = convs.get(body.conversationId);
          if (!found) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'not_found' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversation: found }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: [...convs.values()] }));
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `127.0.0.1:${server.address().port}`;
  };

  const ls1 = await makeCountingLs('tok-del-1', new Map([
    ['ag-target-on-1', { conversationId: 'ag-target-on-1', annotations: { title: 'On 1' }, state: { runState: 'RUN_STATE_RUNNING' } }],
  ]), () => { ls1Gets++; });
  const ls2 = await makeCountingLs('tok-del-2', new Map([
    ['ag-target-on-2', { conversationId: 'ag-target-on-2', annotations: { title: 'On 2' }, state: { runState: 'RUN_STATE_IDLE' } }],
  ]), () => { ls2Gets++; });

  const host1 = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls1,
    csrfToken: 'tok-del-1',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: log1, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host1.close());
  await delay(25);
  const host2 = await startAntigravityHostServer({
    stateDir: fixture.stateDir,
    lsAddress: ls2,
    csrfToken: 'tok-del-2',
    binary,
    env: { ...process.env, FAKE_ANTIGRAVITY_LOG_FILE: log2, FAKE_ANTIGRAVITY_MODE: 'ok' },
  });
  t.after(() => host2.close());

  const claude = await claudeSessionFixture(t, fixture.root, fixture.cwd);
  const sent = await executeBridgeTool('send', {
    app: 'antigravity',
    target_id: 'ag-target-on-1',
    message: 'Single-hop preferredHost delivery',
    message_id: 'wave1b-deliver-1',
  }, {
    stateDir: fixture.stateDir,
    registryDir: claude.registryDir,
    parentPid: process.pid,
    processProbe: claude.processProbe,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: claude.pipe.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
  });
  assert.equal(sent.delivery.status, 'submitted');
  assert.equal(sent.delivery.accepted_into_queue, true);
  // Pre-commit resolveAntigravityTarget probes host2 (1x 404) then host1 (1x 200);
  // commit() sends straight to preferredHost=host1 (1x mandatory pre-write GetConversation inside /send).
  assert.equal(ls2Gets, 1, 'host2 must only be probed once (no redundant 2nd commit get or sendToAntigravity scan)');
  assert.equal(ls1Gets, 2, 'host1 must only see 1 resolve + 1 mandatory pre-write /send GetConversation');
  assert.equal(readJsonl(log1).length, 1);

  // SAFE_ANTIGRAVITY_CATALOG_WARNINGS passes through partial & stale warnings while stripping raw unapproved warnings.
  const catalog = await antigravityProvider.listPanelCatalog({
    config: {
      stateDir: fixture.stateDir,
      env: {},
      antigravity: {
        async list() {
          return {
            conversations: [{ conversation_id: 'ag-c1', title: 'C1', status: 'idle', updated_at: '2026-12-10T01:00:00Z' }],
            warnings: [ANTIGRAVITY_PARTIAL_LIST_WARNING, ANTIGRAVITY_STALE_LIST_WARNING, 'UNSAFE RAW SECRET /tmp/leak'],
          };
        },
      },
    },
    exchange: null,
  });
  assert.deepEqual(catalog.warnings, [ANTIGRAVITY_PARTIAL_LIST_WARNING, ANTIGRAVITY_STALE_LIST_WARNING]);
  assert.deepEqual(catalog.publicWarnings, [ANTIGRAVITY_PARTIAL_LIST_WARNING, ANTIGRAVITY_STALE_LIST_WARNING]);
});

test('Wave 1B: caller receivedAt preserves queued toolArgs match without extending TTL on future timestamps, and pruneCallersDir cleans stale corrupt files while keeping fresh ones fail-closed', async t => {
  const fixture = await nativeFixture(t);
  const baseNow = Date.now();
  const sendArgs = { app: 'claude', target_id: 'c-queued', message: 'queued send' };
  const argsHash = hashAntigravityArgs(sendArgs);

  // 1. Queued call: recorded at T=0, receivedAt=T+2s, looked up at T+45s (>30s TOOL_ARGS_TTL_MS, <=60s CALLER_TTL_MS) -> matches!
  recordAntigravityCaller({
    stateDir: fixture.stateDir,
    conversationId: 'conv-queued',
    toolName: 'send',
    argsHash,
    event: 'PreToolUse',
    now: baseNow,
  });
  const queuedMatch = await resolveAntigravityCaller({
    stateDir: fixture.stateDir,
    env: { MULTI_AGENT_BRIDGE_CLIENT: 'antigravity' },
    toolName: 'send',
    args: sendArgs,
    now: baseNow + 45_000,
    receivedAt: baseNow + 2_000,
  });
  assert.equal(queuedMatch.conversationId, 'conv-queued');
  assert.equal(queuedMatch.source, 'hook');

  // 2. Future receivedAt is clamped to now and cannot extend TOOL_ARGS_TTL_MS; entry older than CALLER_TTL_MS still fails even with early receivedAt.
  recordAntigravityCaller({
    stateDir: fixture.stateDir,
    conversationId: 'conv-clamped',
    toolName: 'send',
    argsHash,
    event: 'PreToolUse',
    now: baseNow,
  });
  assert.equal(
    lookupAntigravityCaller({
      stateDir: fixture.stateDir,
      toolName: 'send',
      argsHash,
      now: baseNow + TOOL_ARGS_TTL_MS + 5_000,
      receivedAt: baseNow + TOOL_ARGS_TTL_MS + 50_000,
      allowSessionFallback: false,
    }),
    null,
    'future receivedAt must be clamped to now and cannot extend TOOL_ARGS_TTL_MS',
  );
  assert.equal(
    lookupAntigravityCaller({
      stateDir: fixture.stateDir,
      toolName: 'send',
      argsHash,
      now: baseNow + CALLER_TTL_MS + 5_000,
      receivedAt: baseNow + 1_000,
      allowSessionFallback: false,
    }),
    null,
    'entry older than CALLER_TTL_MS at now must still be rejected regardless of receivedAt',
  );

  // 3. pruneCallersDir: fresh corrupt ptu/ses files stay fail-closed; stale corrupt files (> CALLER_TTL_MS mtime) are unlinked!
  const pruneFixture = await nativeFixture(t);
  const callersDir = path.join(pruneFixture.stateDir, 'antigravity-callers');
  fs.mkdirSync(callersDir, { recursive: true, mode: 0o700 });
  const freshCorrupt = path.join(callersDir, 'ses-1111111111111111.json');
  const staleCorruptPtu = path.join(callersDir, `ptu-${String(baseNow - 120_000).padStart(13, '0')}-deadbeef.json`);
  const staleCorruptSes = path.join(callersDir, 'ses-2222222222222222.json');
  fs.writeFileSync(freshCorrupt, '{fresh-corrupt');
  fs.writeFileSync(staleCorruptPtu, '{stale-corrupt-ptu');
  fs.writeFileSync(staleCorruptSes, JSON.stringify({ schemaVersion: 999, broken: true }));

  const staleSec = Math.floor((baseNow - CALLER_TTL_MS - 10_000) / 1000);
  fs.utimesSync(staleCorruptPtu, staleSec, staleSec);
  fs.utimesSync(staleCorruptSes, staleSec, staleSec);

  // Recording a fresh entry triggers pruneCallersDir(dir, baseNow): stale corrupt files are unlinked, fresh corrupt file survives!
  recordAntigravityCaller({
    stateDir: pruneFixture.stateDir,
    conversationId: 'conv-after-corrupt',
    event: 'PreInvocation',
    now: baseNow,
  });
  assert.equal(fs.existsSync(staleCorruptPtu), false, 'stale corrupt ptu-* file must be pruned');
  assert.equal(fs.existsSync(staleCorruptSes), false, 'stale corrupt ses-* file must be pruned');
  assert.equal(fs.existsSync(freshCorrupt), true, 'fresh corrupt file must remain fail-closed');

  // Fresh corrupt file still causes lookupAntigravityCaller to throw state_unavailable.
  assert.throws(
    () => lookupAntigravityCaller({ stateDir: pruneFixture.stateDir, now: baseNow }),
    err => err.reason === 'state_unavailable',
  );

  // Once freshCorrupt becomes stale (> CALLER_TTL_MS), next recordAntigravityCaller prunes it and caller lookup recovers!
  fs.utimesSync(freshCorrupt, staleSec, staleSec);
  recordAntigravityCaller({
    stateDir: pruneFixture.stateDir,
    conversationId: 'conv-after-corrupt',
    event: 'PreInvocation',
    now: baseNow,
  });
  assert.equal(fs.existsSync(freshCorrupt), false);
  const recovered = lookupAntigravityCaller({ stateDir: pruneFixture.stateDir, now: baseNow, allowSessionFallback: true });
  assert.equal(recovered?.conversationId, 'conv-after-corrupt');
});
