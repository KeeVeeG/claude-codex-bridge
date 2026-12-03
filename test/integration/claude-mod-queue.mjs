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
import { readProcessStart } from '../../lib/claude-process.mjs';
import { canonicalClaudeSocket } from '../../lib/claude-sessions.mjs';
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

async function until(check, description) {
  const end = performance.now() + 15_000;
  while (!check()) {
    if (performance.now() >= end) assert.fail('Timed out waiting for ' + description);
    await sleep(50);
  }
}

test('a busy mod delivers accepted messages after their Codex sender processes exit', { timeout: 150_000 }, async t => {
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
  const env = { ...process.env, CLAUDE_CODEX_BRIDGE_STATE_DIR: stateDir, CLAUDE_CODEX_BRIDGE_REGISTRY_DIR: registryDir };
  const receiver = await bridgeProcess({ ...env, CLAUDE_CODE_MESSAGING_SOCKET: socket }, 'claude-code');
  async function fromCodex(threadId, name, args) {
    const sender = await bridgeProcess(env, 'codex');
    try { return await sender.tool(name, args, { 'x-codex-turn-metadata': { thread_id: threadId } }); }
    finally { await sender.close(); }
  }

  // The actual hook, MCP servers, native process checks and TLS inbox run unchanged.
  // Only the Claude Mods host is simulated, so we can suspend one prompt beyond both old expiry timers.
  const hooks = new Map(), prompts = [];
  let release, hostError, drained = false;
  const held = new Promise(resolve => { release = resolve; });
  const host = {
    session: { id: async () => sessionId }, env: { get: async () => 'cli' }, settings: { read: async () => 'accept' },
    clock: { after(ms, cb) { const timer = setTimeout(cb, ms); return { cancel: () => clearTimeout(timer) }; } },
    mcp: { connect: async () => ({ isConnected: true, server: 'bridge' }),
      async call(_server, name, args) {
        const reply = await receiver.tool(name, args, { 'claudecode/toolUseId': 'toolu_plugin_test' })
          .catch(error => { hostError = error; throw error; });
        if (args.action === 'take' && !reply.id && prompts.length >= 3) drained = true;
        return { structuredContent: reply };
      } },
    prompt: { submit: async ({ text }) => { prompts.push(text); if (prompts.length === 1) await held; return { text }; } },
  };
  register((name, handler) => hooks.set(name, handler));
  try {
    await hooks.get('session.start')(host, { isInteractive: true }, async () => ({}));
    await until(() => {
      if (hostError) throw hostError;
      return existsSync(path.join(stateDir, 'claude-mod-inbox', process.pid + '.json'));
    }, 'the live receiver');
    const sends = ['first', 'second', 'late'].map(message => ({ threadId: randomUUID(),
      args: { session_id: sessionId, message_id: randomUUID(), message } }));
    for (const [index, { threadId, args }] of sends.slice(0, 2).entries()) {
      const result = await fromCodex(threadId, 'send_to_claude', args);
      assert.equal(result.outcome.reason, 'submitted');
      assert.equal(result.delivery.accepted_into_queue, true);
      if (index === 0) await until(() => prompts.length === 1, 'the first prompt to enter Claude');
    }
    const { threadId, args } = sends[1];
    const replay = await fromCodex(threadId, 'send_to_claude', args);
    assert.equal(replay.outcome.reason, 'already_submitted');
    assert.equal(replay.delivery.accepted_into_queue, true);
    const history = await fromCodex(threadId, 'list_deliveries', { message_id: args.message_id });
    assert.equal(history.deliveries[0].accepted_into_queue, true);
    await sleep(67_000);
    const late = await fromCodex(sends[2].threadId, 'send_to_claude', sends[2].args);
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
    await hooks.get('session.end')(host, { sessionId }, async () => ({}));
    await receiver.close();
  }
});
