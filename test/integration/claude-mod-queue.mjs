import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { register } from '../../hooks/receive.js';
import { readProcessStart } from '../../lib/providers/claude/process.mjs';
import { canonicalClaudeSocket } from '../../lib/providers/claude/sessions.mjs';
import { mockPipe, nativeFixture } from '../native-helpers.mjs';

async function bridgeProcess(env, clientName) {
  const server = fileURLToPath(new URL('../../scripts/mcp.mjs', import.meta.url));
  const child = spawn(process.execPath, [server], { env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let nextId = 0;
  async function rpc(method, params) {
    const id = ++nextId;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const { value, done } = await lines.next();
    assert.ok(!done, 'MCP server exited before replying');
    const reply = JSON.parse(value);
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined);
    return reply.result;
  }
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: clientName, version: '1' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return {
    async tool(name, args, meta) {
      const result = await rpc('tools/call', { name, arguments: args, _meta: meta });
      assert.notEqual(result.isError, true, result.content?.[0]?.text);
      return result.structuredContent;
    },
    async close() { child.stdin.end(); assert.equal((await closed)[0], 0); },
  };
}

async function until(check, description, ms = 15_000) {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() >= end) assert.fail('Timed out waiting for ' + description);
    await sleep(50);
  }
}

// One registered Claude window with a mock native inbox, its bridge server, and Codex senders.
async function claudeWindow(t) {
  const { root, stateDir, cwd } = await nativeFixture(t);
  const native = await mockPipe(t), sessionId = randomUUID();
  const registryDir = path.join(root, 'sessions'), socket = native.pipePath;
  const windows = process.platform === 'win32';
  const pidDomain = windows ? 'win32:' + hostname().toLowerCase() : 'darwin';
  const { start } = await readProcessStart(process.pid);
  mkdirSync(registryDir);
  writeFileSync(path.join(registryDir, process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId,
    procStart: start, pidDomain, entrypoint: 'cli', messagingSocketPath: socket, cwd, status: 'busy' }));
  const socketId = createHash('sha256').update(canonicalClaudeSocket(socket)).digest('hex');
  writeFileSync(path.join(registryDir, process.pid + '.' + socketId + '.key'), JSON.stringify({
    peerToken: randomBytes(16).toString('hex'), pidDomain, [windows ? 'procStartFt' : 'procStart']: start }));
  const env = { ...process.env, MULTI_AGENT_BRIDGE_STATE_DIR: stateDir, MULTI_AGENT_BRIDGE_REGISTRY_DIR: registryDir };
  const receiver = await bridgeProcess({ ...env, CLAUDE_CODE_MESSAGING_SOCKET: socket }, 'claude-code');
  async function fromCodex(threadId, name, args) {
    const sender = await bridgeProcess(env, 'codex');
    try { return await sender.tool(name, args, { 'x-codex-turn-metadata': { thread_id: threadId } }); }
    finally { await sender.close(); }
  }
  return { sessionId, stateDir, native, receiver, fromCodex };
}

// The actual hook, MCP servers, native process checks and TLS inbox run unchanged; only the Claude Mods host is simulated.
function modHost({ sessionId, receiver }, { settings = async () => 'accept', submit, onReply = () => {} }) {
  const hooks = new Map(), host = {
    session: { id: async () => sessionId }, env: { get: async () => 'cli' }, settings: { read: settings },
    clock: { after(ms, cb) { const timer = setTimeout(cb, ms); return { cancel: () => clearTimeout(timer) }; } },
    mcp: { connect: async () => ({ isConnected: true, server: 'bridge' }),
      async call(_server, name, args) {
        const reply = await receiver.tool(name, args, { 'claudecode/toolUseId': 'toolu_plugin_test' })
          .catch(error => { host.error = error; throw error; });
        onReply(args, reply);
        return { structuredContent: reply };
      } },
    prompt: { submit },
  };
  register((name, handler) => hooks.set(name, handler));
  return {
    host,
    start: () => hooks.get('session.start')(host, { isInteractive: true }, async () => ({})),
    end: () => hooks.get('session.end')(host, { sessionId }, async () => ({})),
  };
}

async function receiverReady(window, mod) {
  await until(() => {
    if (mod.host.error) throw mod.host.error;
    return existsSync(path.join(window.stateDir, 'claude-mod-inbox', process.pid + '.json'));
  }, 'the live receiver');
}

test('a busy mod delivers accepted messages after their Codex sender processes exit', { timeout: 150_000 }, async t => {
  const window = await claudeWindow(t);
  const { native, receiver, fromCodex, sessionId } = window;
  // Suspend one prompt beyond both old expiry timers.
  const prompts = [];
  let release, drained = false;
  const held = new Promise(resolve => { release = resolve; });
  const mod = modHost(window, {
    onReply(args, reply) { if (args.action === 'take' && !reply.id && prompts.length >= 3) drained = true; },
    async submit({ text }) { prompts.push(text); if (prompts.length === 1) await held; return { text }; },
  });
  try {
    await mod.start();
    await receiverReady(window, mod);
    const sends = ['first', 'second', 'late'].map(message => ({ threadId: randomUUID(),
      args: { app: 'claude', target_id: sessionId, message_id: randomUUID(), message } }));
    for (const [index, { threadId, args }] of sends.slice(0, 2).entries()) {
      const result = await fromCodex(threadId, 'send', args);
      assert.equal(result.outcome.reason, 'submitted');
      assert.equal(result.delivery.accepted_into_queue, true);
      if (index === 0) await until(() => prompts.length === 1, 'the first prompt to enter Claude');
    }
    const { threadId, args } = sends[1];
    const replay = await fromCodex(threadId, 'send', args);
    assert.equal(replay.outcome.reason, 'already_submitted');
    assert.equal(replay.delivery.accepted_into_queue, true);
    const history = await fromCodex(threadId, 'list_deliveries', { message_id: args.message_id });
    assert.equal(history.deliveries[0].accepted_into_queue, true);
    await sleep(67_000);
    const late = await fromCodex(sends[2].threadId, 'send', sends[2].args);
    assert.equal(late.delivery.accepted_into_queue, true, 'the still-busy receiver can accept another sender');
    assert.equal(prompts.length, 1, 'the second message remained in the recipient queue');
    release();
    await until(() => drained, 'all pending follow-ups and an empty poll');
    assert.equal(prompts.length, sends.length);
    for (const [index, { threadId, args }] of sends.entries()) {
      assert.ok(prompts[index].startsWith('[From Codex terminal session "' + threadId + '"; bridge message "' + args.message_id + '"'));
      assert.equal(prompts[index].split('\n\n').at(-1), args.message);
    }
    assert.equal(native.connections.length, 0, 'no alternate native delivery');
  } finally {
    release();
    await mod.end();
    await receiver.close();
  }
});

test('an interrupted chat keeps its queue; an inbound hold then hands it to the native inbox in order', { timeout: 120_000 }, async t => {
  const window = await claudeWindow(t);
  const { native, receiver, fromCodex, sessionId } = window;
  const attempts = [];
  let policy = 'accept';
  const mod = modHost(window, {
    settings: async () => policy,
    async submit({ text }) { attempts.push(text); return { drop: 'the session was stopped and nobody has sent input since' }; },
  });
  const delivered = () => native.messages.filter(entry => entry.message.type === 'user').map(entry => entry.message);
  try {
    await mod.start();
    await receiverReady(window, mod);
    const sends = ['first', 'second', 'after the hand-off'].map(message => ({ threadId: randomUUID(),
      args: { app: 'claude', target_id: sessionId, message_id: randomUUID(), message } }));
    for (const { threadId, args } of sends.slice(0, 2)) {
      assert.equal((await fromCodex(threadId, 'send', args)).delivery.accepted_into_queue, true);
    }
    await until(() => attempts.length === 1, 'the prompt Claude refused after Esc');
    policy = 'hold'; // The user tightens the policy while the message waits for their next input.
    await until(() => delivered().length === 2 && !existsSync(path.join(window.stateDir, 'claude-mod-inbox', process.pid + '.json')),
      'the hand-off', 30_000);
    const third = await fromCodex(sends[2].threadId, 'send', sends[2].args);
    assert.equal(third.outcome.reason, 'submitted');
    assert.notEqual(third.delivery.accepted_into_queue, true);
    await until(() => delivered().length === 3, 'the direct native delivery');
    assert.equal(attempts.length, 1, 'nothing is offered to Claude under a hold');
    for (const [index, message] of delivered().entries()) {
      assert.equal(message.from, 'Codex task ' + sends[index].threadId);
      assert.equal(message.session_id, sessionId);
      assert.ok(message.message.content.includes(sends[index].args.message_id));
      assert.ok(message.message.content.endsWith('\n\n' + sends[index].args.message + '\n</cross-session-message>'));
    }
  } finally {
    await mod.end();
    await receiver.close();
  }
});

test('a settings read failure after take preserves the unseen message when the next poll sees hold', { timeout: 90_000 }, async t => {
  const window = await claudeWindow(t);
  const { native, receiver, fromCodex, sessionId } = window;
  const sends = ['A', 'B', 'C'].map(message => ({ threadId: randomUUID(),
    args: { app: 'claude', target_id: sessionId, message_id: randomUUID(), message } }));
  let taken = false, failedCheck = false, submissions = 0, finishSending;
  const allQueued = new Promise(resolve => { finishSending = resolve; });
  const mod = modHost(window, {
    onReply(args, reply) { if (args.action === 'take' && reply.id) taken = true; },
    async settings({ source }) {
      if (source === undefined && taken && !failedCheck) {
        await allQueued;
        failedCheck = true;
        throw new Error('Temporary settings read failure');
      }
      return failedCheck ? 'hold' : 'accept';
    },
    async submit({ text }) { submissions++; return { text }; },
  });
  const deliveries = () => native.messages.filter(entry => entry.message.type === 'user').map(entry => entry.message);
  try {
    await mod.start();
    await receiverReady(window, mod);
    for (const { threadId, args } of sends) {
      assert.equal((await fromCodex(threadId, 'send', args)).delivery.accepted_into_queue, true);
    }
    finishSending();
    await until(() => deliveries().some(item => item.message.content.includes(sends[2].args.message_id)),
      'the last queued message in the native inbox', 30_000);
    assert.equal(failedCheck, true);
    assert.equal(submissions, 0);
    assert.deepEqual(deliveries().map(item => item.from), sends.map(send => 'Codex task ' + send.threadId));
    for (const [index, item] of deliveries().entries()) assert.ok(item.message.content.includes(sends[index].args.message_id));
  } finally {
    finishSending();
    await mod.end();
    await receiver.close();
  }
});
