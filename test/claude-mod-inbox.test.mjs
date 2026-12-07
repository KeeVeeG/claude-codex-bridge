import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ServerResponse } from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createClaudeModInbox, sendToClaudeMod } from '../lib/providers/claude/mod-inbox.mjs';

function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mod-'));
  const endpoint = { pid: process.pid, sessionId: randomUUID(), procStart: '12345', pidDomain: 'local',
    token: randomBytes(16).toString('hex') };
  const listeners = [];
  t.after(async () => {
    for (const inbox of listeners.reverse()) await inbox.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const open = (window = endpoint) => {
    const inbox = createClaudeModInbox(stateDir, window);
    listeners.push(inbox);
    return inbox;
  };
  const registration = path.join(stateDir, 'claude-mod-inbox', `${endpoint.pid}.json`);
  return { stateDir, endpoint, open, registration,
    send: (options = {}) => sendToClaudeMod({ stateDir, endpoint, message: 'A new message\nwith Unicode Ж', verify: async () => {}, ...options }) };
}

test('authenticated queue receipts precede polling and a renewing busy mod can outlast the sender deadline', async t => {
  const f = fixture(t), inbox = f.open();
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  await inbox.ready();
  let verified = 0;
  const first = await f.send({ verify: async () => { verified++; } });
  assert.deepEqual(first, { status: 'queued', method: 'claude_mod', acknowledged: true });
  assert.equal(inbox.hasPending(), true);
  const item = await inbox.take();
  assert.equal(item.queued, true);
  assert.equal(verified, 1);
  assert.equal(item.text, 'A new message\nwith Unicode Ж');
  now += 90_000;
  inbox.renew(); // The mod renews while Claude holds the claimed prompt.
  assert.deepEqual(await f.send({ message: 'A second sender', verify: async () => { verified++; } }), first);
  assert.deepEqual(await f.send({ message: 'Third' }), first);
  now += 90_000;
  assert.equal(await f.send({ message: 'Unread' }), null, 'without renewal pending work does not keep intake open');
  assert.equal(verified, 2);
  assert.equal(inbox.settle(randomUUID(), true), false);
  assert.equal(inbox.settle(item.id, true), true);
  assert.equal(inbox.settle(item.id, true), false);
  const next = await inbox.take();
  assert.equal(next.text, 'A second sender');
  assert.notEqual(next.id, item.id);
  inbox.settle(next.id, true);
  const third = await inbox.take();
  assert.equal(third.text, 'Third');
  inbox.settle(third.id, true);
  assert.equal(inbox.hasPending(), false);
  const record = fs.readFileSync(f.registration, 'utf8');
  assert.ok(!record.includes(f.endpoint.token) && !record.includes('A new message'));
});

test('a later sender can finish uploading first while consumption stays in admission order', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  let release, admitted;
  const held = new Promise(resolve => { release = resolve; });
  const checking = new Promise(resolve => { admitted = resolve; });
  const first = f.send({ message: 'first', verify: () => { admitted(); return held; } });
  try {
    await checking;
    assert.equal(inbox.hasPending(), false);
    assert.equal((await f.send({ message: 'second' })).status, 'queued');
  } finally { release(); }
  await first;
  for (const expected of ['first', 'second']) {
    const item = await inbox.take();
    assert.equal(item.text, expected);
    inbox.settle(item.id, true);
  }
});

test('a sender cancelled during verification leaves no message for the next poll', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  const controller = new AbortController();
  const stopped = assert.rejects(f.send({ signal: controller.signal, verify: async () => { controller.abort(); } }),
    error => error.code === 'ABORT_ERR' && !error.deliveryUnknown);
  await stopped;
  assert.equal(inbox.hasPending(), false);
  await f.send({ message: 'Still wanted' });
  const next = await inbox.take();
  assert.equal(next.text, 'Still wanted');
  inbox.settle(next.id, true);
});

test('queue capacity counts full bodies and a claimed item, and frees space at settlement', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  const message = 'x'.repeat(1_048_576);
  await f.send({ message });
  const claimed = await inbox.take();
  for (let i = 0; i < 3; i++) await f.send({ message });
  let verified = false;
  await assert.rejects(f.send({ verify: async () => { verified = true; } }),
    error => error.reason === 'target_busy' && !error.deliveryUnknown);
  assert.equal(verified, false);
  inbox.settle(claimed.id, true);
  await f.send({ message: 'Still wanted' });
  for (let i = 0; i < 3; i++) {
    const item = await inbox.take();
    assert.equal(item.text, message);
    inbox.settle(item.id, true);
  }
  const next = await inbox.take();
  assert.equal(next.text, 'Still wanted');
  inbox.settle(next.id, true);
});

test('only an absent/inactive exact window can select native transport', async t => {
  const f = fixture(t);
  assert.equal(await f.send(), null);
  const inbox = f.open();
  await inbox.ready();
  assert.equal(await f.send({ endpoint: { ...f.endpoint, sessionId: randomUUID() } }), null);
  let verified = 0;
  await assert.rejects(f.send({ endpoint: { ...f.endpoint, token: randomBytes(16).toString('hex') },
    verify: async () => { verified++; } }), { reason: 'target_unverified' });
  assert.equal(verified, 0);
  await inbox.close();
  assert.equal(await f.send(), null);
});

test('publication can retry on the same inbox; damaged neighbors count against capacity but stay isolated', async t => {
  const f = fixture(t), inbox = f.open(), dir = path.dirname(f.registration);
  fs.mkdirSync(dir, { mode: 0o700 });
  const first = f.endpoint.pid + 1;
  for (let pid = first; pid < first + 256; pid++) fs.writeFileSync(path.join(dir, `${pid}.json`), '{');
  await assert.rejects(inbox.take(), { reason: 'server_busy' });
  assert.equal(fs.existsSync(f.registration), false);
  fs.unlinkSync(path.join(dir, `${first}.json`));
  await inbox.ready();
  await assert.rejects(f.send({ endpoint: { ...f.endpoint, pid: first + 1 } }), { reason: 'state_unavailable' });
  assert.equal(fs.readFileSync(path.join(dir, `${first + 1}.json`), 'utf8'), '{');
  const sent = f.send();
  const item = await inbox.take();
  assert.equal(inbox.settle(item.id, true), true);
  assert.equal((await sent).acknowledged, true);
});

test('check the live target again before sending any text', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  const error = Object.assign(new Error('Window switched.'), { reason: 'target_changed' });
  await assert.rejects(f.send({ verify: async () => { throw error; } }), error);
  const controller = new AbortController();
  const waiting = inbox.take({ signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, { code: 'ABORT_ERR' });
});

test('a later policy refusal or an abandoned claim consumes only that exact queued message', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  for (const message of ['refused', 'uncertain', 'next']) assert.equal((await f.send({ message })).status, 'queued');
  const first = await inbox.take();
  assert.equal(first.text, 'refused');
  assert.equal(inbox.settle(first.id, false), true);
  const second = await inbox.take();
  assert.equal(second.text, 'uncertain');
  assert.equal(inbox.abandon(first.id), false);
  assert.equal(inbox.abandon(second.id), true);
  const third = await inbox.take();
  assert.equal(third.text, 'next');
  assert.equal(inbox.settle(third.id, true), true);
  assert.equal(inbox.hasPending(), false);
});

test('a released message keeps its place; a hand-off forwards in order what Claude never saw while intake stays open', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  for (const message of ['seen', 'released', 'queued']) await f.send({ message, from: `Codex task ${message} Ж` });
  const seen = await inbox.take();
  assert.equal(inbox.settle(seen.id, true), true);
  const released = await inbox.take();
  assert.equal(inbox.release(released.id), true);
  assert.equal(inbox.release(released.id), false);
  assert.deepEqual(await inbox.take(), released, 'after Esc the same claim returns at the head');
  assert.equal(inbox.release(released.id), true);
  // A sender still verifying its target holds its place without text.
  let resume, verifying;
  const checked = new Promise(resolve => { verifying = resolve; });
  const uploading = f.send({ message: 'uploading', verify: () => { verifying(); return new Promise(resolve => { resume = resolve; }); } });
  await checked;
  const forwarded = [];
  let reachedUpload;
  const waiting = new Promise(resolve => { reachedUpload = resolve; });
  const closing = inbox.close({ forward: async item => { if (forwarded.push(item) === 2) reachedUpload(); } });
  await waiting;
  assert.equal(await inbox.take(), null, 'nothing is offered to Claude during a hand-off');
  assert.equal((await f.send({ message: 'during hand-off' })).status, 'queued');
  resume();
  assert.equal((await uploading).status, 'queued');
  await closing;
  assert.deepEqual(forwarded.map(item => item.text), ['released', 'queued', 'uploading', 'during hand-off']);
  assert.deepEqual(forwarded.map(item => item.from), ['Codex task released Ж', 'Codex task queued Ж', undefined, undefined]);
  assert.equal(fs.existsSync(f.registration), false);
  assert.equal(await f.send({ message: 'after' }), null, 'later messages use the native inbox');
});

test('a hand-off drops a claim Claude may have seen; a released claim tells an older sender no turn took it', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  const request = https.request;
  let legacy = true;
  t.mock.method(https, 'request', (options, ...args) => {
    const headers = { ...options.headers };
    if (legacy) delete headers['X-Bridge-Receipt'];
    return request({ ...options, headers }, ...args);
  });
  const old = f.send({ message: 'older sender' });
  const claim = await inbox.take();
  assert.equal(claim.queued, undefined);
  assert.equal(inbox.release(claim.id), true);
  await assert.rejects(old, { reason: 'request_rejected' });
  legacy = false;
  await f.send({ message: 'possibly seen' });
  assert.equal((await inbox.take()).text, 'possibly seen');
  const forwarded = [];
  await inbox.close({ forward: async item => { forwarded.push(item); } });
  assert.deepEqual(forwarded, []);
});

test('a queue head taken by the transport can still be forwarded until its ID was exposed to the hook', async t => {
  for (const exposed of [false, true]) {
    const f = fixture(t), inbox = f.open(), forwarded = [];
    await inbox.ready();
    for (const message of ['A', 'B']) await f.send({ message });
    const offered = await inbox.take();
    await inbox.close({ forward: async item => { forwarded.push(item.text); }, exposedId: exposed ? offered.id : null });
    assert.deepEqual(forwarded, exposed ? ['B'] : ['A', 'B']);
  }
});

test('a legacy sender disconnecting after take preserves the claim and queued followers', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  // A 1.2.1 sender omits queue negotiation and keeps waiting for prompt submission.
  const request = https.request;
  const legacy = t.mock.method(https, 'request', (options, ...args) => {
    const headers = { ...options.headers };
    delete headers['X-Bridge-Receipt'];
    return request({ ...options, headers }, ...args);
  });
  let closed;
  const disconnected = new Promise(resolve => { closed = resolve; });
  const writeContinue = ServerResponse.prototype.writeContinue;
  const observe = t.mock.method(ServerResponse.prototype, 'writeContinue', function (...args) {
    this.once('close', closed);
    return writeContinue.apply(this, args);
  });
  const controller = new AbortController();
  const oldSend = assert.rejects(f.send({ signal: controller.signal }), { reason: 'delivery_unconfirmed' });
  const first = await inbox.take();
  legacy.mock.restore();
  observe.mock.restore();
  assert.equal((await f.send({ message: 'queued follower' })).status, 'queued');
  controller.abort();
  await Promise.all([oldSend, disconnected]);
  assert.equal(inbox.settle(first.id, true), true);
  const follower = await inbox.take();
  assert.equal(follower.text, 'queued follower');
  assert.equal(inbox.settle(follower.id, true), true);
  assert.equal(inbox.hasPending(), false);
});

test('a lost queue acknowledgement is uncertain and leaves the accepted body only in its original window', async t => {
  const f = fixture(t), first = f.open();
  await first.ready();
  const writeHead = ServerResponse.prototype.writeHead;
  const drop = t.mock.method(ServerResponse.prototype, 'writeHead', function (status, ...args) {
    if (status === 202) this.socket.destroy();
    return writeHead.call(this, status, ...args);
  });
  await assert.rejects(f.send(), { reason: 'delivery_unconfirmed', deliveryUnknown: true });
  drop.mock.restore();
  const claimed = await first.take();
  assert.ok(claimed);
  assert.equal(first.hasPending(), true);
  const replacement = f.open();
  await assert.rejects(replacement.ready(), { reason: 'target_busy' });
  await first.close();
  await replacement.ready();
  assert.equal(first.hasPending(), false);
  assert.equal(replacement.settle(claimed.id, true), false);
  const next = f.send({ message: 'After reload.' });
  const item = await replacement.take();
  assert.equal(item.text, 'After reload.');
  replacement.settle(item.id, true);
  assert.equal((await next).acknowledged, true);
});

test('switching conversations after TLS authentication cuts off a stale sender during verification', async t => {
  const f = fixture(t), first = f.open();
  await first.ready();
  const second = f.open({ ...f.endpoint, sessionId: randomUUID() });
  await assert.rejects(f.send({ verify: () => second.ready() }), { reason: 'target_changed' });
  await first.close();
  assert.ok(fs.existsSync(f.registration));
});

test('independent listeners preserve the old generation until its native hand-off completes', async t => {
  const f = fixture(t), first = f.open(), replacement = f.open();
  await first.ready();
  for (const message of ['A', 'B']) await f.send({ message });
  let release, entered;
  const hold = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const forwarded = [];
  const closing = first.close({ forward: async ({ text }) => {
    if (text === 'A') { entered(); await hold; }
    forwarded.push(text);
  } });
  try {
    await started;
    await assert.rejects(replacement.ready(), { reason: 'target_busy' });
    assert.equal((await f.send({ message: 'C' })).status, 'queued');
    const request = https.request;
    t.mock.method(https, 'request', (options, ...args) => {
      const headers = { ...options.headers };
      delete headers['X-Bridge-Receipt'];
      return request({ ...options, headers }, ...args);
    });
    await assert.rejects(f.send({ message: 'legacy', verify: () => assert.fail('Unexpected legacy admission') }), { reason: 'target_busy' });
  } finally { release(); await closing; }
  await replacement.ready();
  assert.deepEqual(forwarded, ['A', 'B', 'C']);
});

test('an idle listener yields and a stale registration with a live owner PID can be replaced', async t => {
  const f = fixture(t), first = f.open(), second = f.open(), third = f.open();
  await first.ready();
  await second.ready();
  await assert.rejects(first.take(), { reason: 'caller_changed' });
  const record = fs.readFileSync(f.registration);
  await second.close();
  fs.writeFileSync(f.registration, record); // A stopped listener can leave its address behind.
  await third.ready();
  assert.equal((await f.send({ message: 'after reload' })).status, 'queued');
  assert.equal((await third.take()).text, 'after reload');
});
