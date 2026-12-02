import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from '../hooks/receive.js';

function runtime({ enabled, entrypoint = 'cli', settings = {} } = {}) {
  const hooks = new Map(), timers = [], calls = [], prompts = [];
  const host = { id: 'first', item: {}, settings, hooks, calls, timers, prompts };
  const $ = {
    plugin: { name: 'bridge-claude-codex' },
    session: { id: async () => host.readId ? host.readId() : host.id },
    env: { get: async () => entrypoint },
    settings: { read: async ({ key, source }) => {
      assert.equal(key, 'crossSessionInbound');
      return host.settings[source ?? 'merged'];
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
        if (args.action === 'close') await host.close?.();
        const value = args.action === 'take' ? await (host.take?.() ?? host.item) : {};
        return { content: [{ type: 'text', text: JSON.stringify(value) }] };
      }
    },
    prompt: { submit: async args => {
      prompts.push(args);
      await host.beforeDispatch?.();
      return host.emit('prompt.submit', { ...args, origin: { kind: 'plugin', name: $.plugin.name } },
        () => host.submit ? host.submit(args) : { text: args.text });
    } }
  };
  register((name, matcher, fn) => {
    const hook = fn ? { matcher, fn } : { fn: matcher };
    hooks.set(name, hook);
    return { catch(handler) { hook.failed = handler; } };
  }, enabled === undefined ? {} : { receiveCodexMessages: enabled });
  host.emit = async (name, event, next = async () => ({})) => {
    const hook = hooks.get(name);
    if (!hook || (hook.matcher && !Object.entries(hook.matcher.origin).every(([k, v]) => event.origin[k] === v))) return next(event);
    let answer;
    const forward = e => {
      if (!forward.called) { forward.called = true; answer = (async () => next(e))(); }
      return answer;
    };
    try { return await hook.fn($, event, forward); }
    catch (error) { if (hook.failed) return hook.failed($, event, forward); throw error; }
  };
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
    [{ merged: 'hold' }, false], [{ merged: 'typo', policy: 'accept' }, false],
    [{ merged: 'accept', project: 'refuse' }, false],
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
    [() => ({}), undefined], [() => ({ text: 'accepted?', drop: 'refused?' }), undefined],
  ]) {
    const h = runtime();
    h.item = { id: 'delivery', text: 'peer context' };
    h.submit = submit;
    await h.start();
    await h.tick();
    assert.equal(h.prompts.length, 1);
    assert.equal(h.calls.find(c => c.action === 'settle')?.accepted, expected);
    if (expected === undefined) {
      assert.deepEqual(h.calls.map(c => c.action), ['take', 'close']);
      h.item = {};
      await h.tick();
      assert.equal(h.calls.at(-1).action, 'take');
      assert.equal(h.prompts.length, 1);
    }
  }
});

test('dispatch rechecks only this plugin’s submission, failing closed on a policy read error', async () => {
  for (const change of [h => { h.settings.merged = 'hold'; }, h => { h.id = 'second'; },
    h => { Object.defineProperty(h.settings, 'policy', { get() { throw new Error('unreadable'); } }); }]) {
    const h = runtime();
    h.item = { id: 'delivery', text: 'peer text' };
    h.beforeDispatch = () => change(h);
    let entered = 0;
    h.submit = () => { entered++; return { text: h.item.text }; };
    await h.start();
    await h.tick();
    assert.equal(h.prompts.length, 1);
    assert.equal(entered, 0);
    assert.equal(h.calls.at(-1).accepted, false);
    for (const origin of [{ kind: 'composer' }, { kind: 'peer' }, { kind: 'plugin', name: 'another-plugin' }]) {
      const event = { origin, text: h.item.text };
      assert.equal(await h.emit('prompt.submit', event, e => e), event);
    }
  }
});

test('ending a chat during the pre-poll identity read does not wait on cleanup or revive the poll', async () => {
  const h = runtime();
  await h.start();
  let resolving, entered;
  const reading = new Promise(resolve => { entered = resolve; });
  h.readId = () => new Promise(resolve => { resolving = resolve; entered(); });
  const polling = h.tick();
  await reading;
  let finishClose, forwarded = false;
  h.close = () => new Promise(resolve => { finishClose = resolve; });
  const ending = h.emit('session.end', { sessionId: h.id }, () => { forwarded = true; });
  try { assert.equal(forwarded, true); }
  finally { finishClose(); resolving(h.id); await Promise.all([ending, polling]); }
  assert.deepEqual(h.calls.map(c => c.action), ['close']);
  assert.ok(h.timers.every(t => t.cancelled));
});

test('a stopped generation cannot forward a waiting submission even if the same chat ID returns', async () => {
  const h = runtime();
  let release, enter, forwarded = 0;
  const waiting = new Promise(resolve => { enter = resolve; });
  h.beforeDispatch = () => new Promise(resolve => { release = resolve; enter(); });
  h.submit = args => { forwarded++; return args; };
  h.item = { id: 'old', text: 'held at dispatch' };
  await h.start();
  const old = h.tick();
  await waiting;
  await h.emit('session.end', { sessionId: h.id });
  await h.emit('session.load', {});
  await h.tick();
  assert.deepEqual(h.calls.map(c => c.action), ['take', 'close']);
  release();
  await old;
  assert.equal(forwarded, 0);
  h.beforeDispatch = null;
  h.item = { id: 'new', text: 'new instance only' };
  await h.tick();
  assert.equal(forwarded, 1);
  assert.equal(h.calls.at(-1).id, 'new');
  assert.notEqual(h.calls.at(-1).instance, h.calls[0].instance);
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
