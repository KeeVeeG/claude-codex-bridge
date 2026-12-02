import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from '../hooks/receive.js';

function runtime({ enabled, entrypoint = 'cli', settings = {} } = {}) {
  const hooks = new Map(), timers = [], calls = [], prompts = [];
  const host = { id: 'first', item: {}, settings, hooks, calls, timers, prompts };
  const $ = {
    session: { id: async () => host.id },
    env: { get: async () => entrypoint },
    settings: { read: async ({ key, source }) => {
      assert.equal(key, 'crossSessionInbound');
      return host.settings[source];
    } },
    clock: { after(ms, callback) {
      const timer = { ms, callback, cancelled: false, cancel() { this.cancelled = true; } };
      timers.push(timer);
      return timer;
    } },
    mcp: {
      connect: async name => {
        assert.equal(name, 'bridge-claude-codex');
        return { isConnected: true, server: 'own-bridge' };
      },
      call: async (server, tool, args) => {
        assert.equal(tool, 'claude_mod_inbox');
        assert.equal(server, 'own-bridge');
        calls.push(args);
        const value = args.action === 'take' ? await (host.take?.() ?? host.item) : {};
        return { content: [{ type: 'text', text: JSON.stringify(value) }] };
      }
    },
    prompt: { submit: async args => {
      prompts.push(args);
      return host.submit ? host.submit(args) : { text: args.text };
    } }
  };
  register((name, fn) => hooks.set(name, fn), enabled === undefined ? {} : { receiveCodexMessages: enabled });
  host.emit = (name, event, next = async () => ({})) => hooks.get(name)?.($, event, next);
  host.start = () => host.emit('session.start', { isInteractive: entrypoint === 'cli', surface: null });
  host.tick = async () => {
    const timer = timers.find(t => !t.cancelled);
    assert.ok(timer, 'expected a scheduled receiver');
    timer.cancel();
    await timer.callback();
  };
  return host;
}

test('starts by default on interactive recipients and respects an explicit opt-out', async () => {
  assert.equal(runtime({ enabled: false }).hooks.size, 0);
  const sdk = runtime({ entrypoint: 'sdk-cli' });
  await sdk.start();
  assert.equal(sdk.timers.length, 0);
  const desktop = runtime({ entrypoint: 'claude-desktop-3p' });
  await desktop.start();
  await desktop.tick();
  assert.equal(desktop.calls[0].action, 'take');
  await sdk.emit('session.attach', { surface: 'desktop' });
  assert.equal(sdk.timers.length, 1);
});

test('submits one attributed message, retaining the exact receiver and instance for settlement', async () => {
  const h = runtime();
  h.item = { id: 'delivery', text: 'peer text' };
  await h.start();
  assert.equal(h.calls.length, 0, 'startup does not await the receiver long poll');
  await h.tick();
  assert.deepEqual(h.prompts, [{ text: 'peer text' }]);
  const [take, settle] = h.calls;
  assert.equal(take.session_id, 'first');
  assert.match(take.instance, /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
  assert.deepEqual(settle, { ...take, action: 'settle', id: 'delivery', accepted: true });
});

test('honors native inbound precedence and treats malformed settings as a hold', async () => {
  for (const [settings, expected] of [
    [{}, true], [{ project: 'accept' }, true], [{ policy: 'accept', user: 'hold' }, true],
    [{ flag: 'refuse', user: 'accept' }, false], [{ user: 'accept', local: 'hold' }, false],
    [{ project: 'refuse' }, false], [{ policy: 'accept', user: 'typo' }, false],
    [{ policy: null }, false], [{ local: '' }, false],
  ]) {
    const h = runtime({ settings });
    await h.start();
    await h.tick();
    assert.equal(h.calls.some(c => c.action === 'take'), expected, JSON.stringify(settings));
  }
});

test('a policy tightened during the poll declines the claim and closes this receiver', async () => {
  const h = runtime();
  h.take = () => {
    h.settings.local = 'hold';
    return { id: 'delivery', text: 'waiting message' };
  };
  await h.start();
  await h.tick();
  assert.deepEqual(h.prompts, []);
  assert.deepEqual(h.calls.map(c => c.action), ['take', 'settle', 'close']);
  assert.equal(h.calls[1].accepted, false);
});

test('a drop is a proven refusal; submission errors or a missing result remain uncertain', async () => {
  for (const [submit, expected] of [
    [() => ({ drop: 'stopped' }), false],
    [() => { throw new Error('lost response'); }, undefined],
    [() => ({}), undefined],
  ]) {
    const h = runtime();
    h.item = { id: 'delivery', text: 'peer context' };
    h.submit = submit;
    await h.start();
    await h.tick();
    assert.equal(h.prompts.length, 1);
    assert.equal(h.calls.find(c => c.action === 'settle')?.accepted, expected);
  }
});

test('a clear during a poll cannot deliver into the newly loaded chat', async () => {
  const h = runtime();
  let release, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  h.take = () => new Promise(resolve => { release = resolve; entered(); });
  await h.start();
  const first = h.tick();
  await waiting;
  const old = h.calls[0];
  await h.emit('session.end', { sessionId: 'first', reason: 'clear' });
  h.id = 'second';
  await h.emit('session.load', {});
  release({ id: 'old', text: 'old conversation only' });
  await first;
  assert.deepEqual(h.prompts, []);
  h.take = () => ({});
  await h.tick();
  const replacement = h.calls.filter(c => c.action === 'take').at(-1);
  assert.equal(replacement.session_id, 'second');
  assert.notEqual(replacement.instance, old.instance);
});
