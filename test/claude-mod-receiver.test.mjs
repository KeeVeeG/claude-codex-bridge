import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { claudeModReceiver } from '../lib/claude-mod-receiver.mjs';
import { runMcpServer } from '../scripts/mcp.mjs';

const endpoint = { sessionId: randomUUID(), pid: 123, procStart: '100', pidDomain: 'machine', entrypoint: 'cli', socketPath: '/private/inbox', token: 'test' };
const args = { action: 'take', instance: randomUUID(), session_id: endpoint.sessionId };
const context = { callerSessionId: endpoint.sessionId, signal: new AbortController().signal,
  metadata: { 'claudecode/toolUseId': 'toolu_plugin_test' } };
const reason = expected => error => error.reason === expected;

test('only an interactive main Claude plugin call can bind its own session', async () => {
  let parent = endpoint;
  const receiver = claudeModReceiver({ resolve: async () => parent, open: () => assert.fail('Unexpected receiver') });
  for (const metadata of [{}, { 'claudecode/toolUseId': 'toolu_model' }, { ...context.metadata, 'claudecode/agentId': 'child' }]) {
    await assert.rejects(receiver.call(args, { ...context, metadata }), reason('access_denied'));
  }
  await assert.rejects(receiver.call({ ...args, id: 'foreign' }, context), reason('invalid_argument'));
  await assert.rejects(receiver.call(args, { ...context, callerSessionId: null }), reason('caller_changed'));
  await assert.rejects(receiver.call({ ...args, session_id: 'other' }, context), reason('caller_changed'));
  parent = { ...endpoint, entrypoint: 'sdk-cli' };
  await assert.rejects(receiver.call(args, context), reason('caller_changed'));
});

test('one mod owns the pending claim and settles it only after another caller proof', async () => {
  const settled = [];
  let proofs = 0, closed = 0;
  const inbox = { take: async () => ({ id: '1', text: 'peer text' }), settle(id, accepted) { settled.push([id, accepted]); return true; }, close() { closed++; } };
  const receiver = claudeModReceiver({ resolve: async () => { proofs++; return endpoint; }, open: () => inbox });
  const offered = { id: '1', text: 'peer text', recoverable: true };
  assert.deepEqual(await receiver.call(args, context), offered);
  assert.equal(proofs, 2);
  const ack = { ...args, action: 'settle', id: '1', accepted: true };
  assert.deepEqual(await receiver.call(args, context), offered);
  await assert.rejects(receiver.call({ ...ack, instance: randomUUID() }, context), reason('access_denied'));
  await assert.rejects(receiver.call({ ...ack, id: 'other' }, context), reason('invalid_argument'));
  assert.deepEqual(await receiver.call(ack, context), {});
  assert.deepEqual(await receiver.call(ack, context), {});
  await assert.rejects(receiver.call({ ...ack, accepted: false }, context), reason('invalid_argument'));
  assert.deepEqual(settled, [['1', true]]);
  assert.deepEqual(await receiver.call({ ...args, action: 'close' }, context), {});
  await receiver.close();
  assert.equal(closed, 1);
  await assert.rejects(receiver.call(args, context), reason('caller_changed'));
});

test('a renewing mod keeps its queue through a long submission; a silent one releases the window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queue = [], abandoned = [], accepted = [];
  let closed = 0, renewed = 0;
  const receiver = claudeModReceiver({ resolve: async () => endpoint, open: () => ({
    take: () => queue.shift(), renew() { renewed++; },
    abandon(id) { abandoned.push(id); return true; },
    settle(id, ok) { assert.equal(ok, true); accepted.push(id); return true; },
    close() { closed++; queue.length = 0; },
  }) });
  assert.deepEqual(await receiver.call(args, context), {});
  queue.push({ id: 'first', text: 'in progress' }, { id: 'second', text: 'waiting' });
  t.mock.timers.tick(20_000);
  assert.equal((await receiver.call(args, context)).id, 'first');
  for (let i = 0; i < 20; i++) { // Claude holds the prompt for 160 s; the mod renews every 8 s.
    t.mock.timers.tick(8_000);
    assert.deepEqual(await receiver.call({ ...args, action: 'renew' }, context), {});
  }
  assert.equal(closed, 0, 'a renewing client still owns the claim');
  assert.equal(renewed, 20);
  await assert.rejects(receiver.call({ ...args, action: 'abandon', id: 'second' }, context), reason('invalid_argument'));
  await assert.rejects(receiver.call({ ...args, instance: randomUUID() }, context), reason('access_denied'));
  await receiver.call({ ...args, action: 'abandon', id: 'first' }, context);
  assert.equal((await receiver.call(args, context)).id, 'second');
  t.mock.timers.tick(29_000);
  await receiver.call({ ...args, action: 'settle', id: 'second', accepted: true }, context);
  assert.deepEqual(abandoned, ['first']);
  assert.deepEqual(accepted, ['second']);
  // The hooks worker restarts: the old mod copy stops calling while a message waits.
  queue.push({ id: 'third', text: 'unread' });
  t.mock.timers.tick(29_999);
  await assert.rejects(receiver.call({ ...args, instance: randomUUID() }, context), reason('access_denied'));
  t.mock.timers.tick(1);
  assert.equal(closed, 1, 'a silent instance releases the window even with queued work');
  assert.deepEqual(await receiver.call({ ...args, instance: randomUUID() }, context), {}, 'the fresh copy binds');
  await receiver.close();
});

test('a session or credential switch during the long poll discards the old generation', async () => {
  let current = endpoint, closed = 0;
  const receiver = claudeModReceiver({ resolve: async () => current, open: () => ({
    async take() { current = { ...endpoint, token: 'replaced' }; return { id: '1', text: 'peer text' }; },
    settle: () => assert.fail('Uncertain receipt cannot be settled'), close() { closed++; },
  }) });
  await assert.rejects(receiver.call(args, context), reason('caller_changed'));
  assert.equal(closed, 1);
  await receiver.close();
});

test('a transient or cancelled final proof retains both the unexposed claim and its followers', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    let proofs = 0, closed = 0, opened = 0;
    const queue = [{ id: 'one', text: 'only once' }, { id: 'two', text: 'next accepted' }];
    const receiver = claudeModReceiver({ resolve() {
      if (++proofs === 2) {
        if (cancel) controller.abort();
        else throw new Error('proof unavailable');
      }
      return endpoint;
    }, open() {
      opened++;
      return { take: () => queue.shift(), close: () => { closed++; }, settle: () => true };
    } });
    await assert.rejects(receiver.call(args, { ...context, signal: controller.signal }),
      cancel ? { code: 'ABORT_ERR' } : /proof unavailable/);
    assert.equal(closed, 0);
    for (const id of ['one', 'two']) {
      assert.equal((await receiver.call(args, context)).id, id);
      await receiver.call({ ...args, action: 'settle', id, accepted: true }, context);
    }
    assert.equal(opened, 1);
    await receiver.close();
  }
});

test('a disposition surviving an MCP server restart cannot hold up the next poll', async () => {
  const receiver = claudeModReceiver({ resolve: async () => endpoint, open: () => ({
    take: () => ({ id: 'fresh', text: 'from this generation' }), close() {},
  }) });
  assert.deepEqual(await receiver.call({ ...args, action: 'settle', id: 'prior', accepted: true }, context), {});
  assert.equal((await receiver.call(args, context)).id, 'fresh');
  await receiver.close();
});

test('a stale identity read cannot retire a replacement that bound while it was waiting', async () => {
  const replacement = { ...endpoint, sessionId: randomUUID() };
  let release, closed = 0;
  const first = new Promise(resolve => { release = resolve; });
  let proving = 0;
  const receiver = claudeModReceiver({ resolve: () => proving++ ? replacement : first, open: () => ({
    take: () => null, close: () => { closed++; },
  }) });
  const stale = receiver.call(args, context);
  const current = { ...args, session_id: replacement.sessionId, instance: randomUUID() };
  const caller = { ...context, callerSessionId: replacement.sessionId };
  assert.deepEqual(await receiver.call(current, caller), {});
  release(endpoint);
  await assert.rejects(stale, reason('caller_changed'));
  assert.equal(closed, 0);
  assert.deepEqual(await receiver.call(current, caller), {});
  await receiver.close();
});

test('a take already proving its caller cannot republish a closed receiver', async () => {
  let resumeFirst;
  const first = new Promise(resolve => { resumeFirst = resolve; });
  let proofs = 0;
  const receiver = claudeModReceiver({ resolve: () => proofs++ ? endpoint : first, open: () => assert.fail('receiver reopened') });
  const late = receiver.call(args, context);
  await receiver.call({ ...args, action: 'close' }, context);
  resumeFirst(endpoint);
  await assert.rejects(late, reason('caller_changed'));
});

test('only the Claude host sees the mod tool in MCP discovery; model calls and Codex metadata are rejected', async () => {
  for (const name of ['claude-code', 'codex']) {
    const input = new PassThrough(), output = new PassThrough();
    const replies = new Map();
    let text = '';
    output.on('data', chunk => {
      text += chunk.toString();
      while (text.includes('\n')) {
        const index = text.indexOf('\n');
        const reply = JSON.parse(text.slice(0, index));
        text = text.slice(index + 1);
        replies.set(reply.id, reply);
        output.emit('reply');
      }
    });
    const done = runMcpServer({ input, output, env: {} });
    const send = (method, params, id) => input.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
    try {
      send('initialize', { protocolVersion: '2025-11-25', clientInfo: { name, version: 'test' } }, 1);
      send('notifications/initialized', {});
      send('tools/list', {}, 2);
      send('tools/call', { name: 'claude_mod_inbox', arguments: args }, 3);
      send('tools/call', { name: 'claude_mod_inbox', arguments: args, _meta: { ...context.metadata, 'openai/threadId': 'other' } }, 4);
      while (![2, 3, 4].every(id => replies.has(id))) await once(output, 'reply', { signal: AbortSignal.timeout(3000) });
      assert.equal(replies.get(2).result.tools.some(t => t.name === 'claude_mod_inbox'), name === 'claude-code');
      for (const id of [3, 4]) {
        const reply = replies.get(id);
        if (name === 'claude-code') assert.equal(reply.result._meta['bridge-claude-codex/outcome'].outcome.reason, 'access_denied');
        else assert.equal(reply.error.code, -32602);
      }
    } finally { input.end(); await done; }
  }
});
