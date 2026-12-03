import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { createClaudeModInbox, sendToClaudeMod } from '../lib/claude-mod-inbox.mjs';

function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mod-'));
  const endpoint = { pid: process.pid, sessionId: randomUUID(), procStart: '12345', pidDomain: 'local',
    token: randomBytes(16).toString('hex') };
  const listeners = [];
  t.after(async () => {
    for (const inbox of listeners.reverse()) await inbox.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const open = () => {
    const inbox = createClaudeModInbox(stateDir, endpoint);
    listeners.push(inbox);
    return inbox;
  };
  const registration = path.join(stateDir, 'claude-mod-inbox', `${endpoint.pid}.json`);
  function nextRequest() {
    const { port } = JSON.parse(fs.readFileSync(registration, 'utf8'));
    const requests = channel('http.server.request.start');
    return new Promise(resolve => {
      const arrived = ({ socket }) => {
        if (socket.localPort !== port) return;
        requests.unsubscribe(arrived);
        resolve();
      };
      requests.subscribe(arrived);
    });
  }
  return { stateDir, endpoint, open, registration, nextRequest,
    send: (options = {}) => sendToClaudeMod({ stateDir, endpoint, message: 'A new message\nwith Unicode Ж', verify: async () => {}, ...options }) };
}

test('authenticated mod handoff admits overlapping senders in order and settles each claim separately', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  let verified = 0;
  const sent = f.send({ verify: async () => { verified++; } });
  const item = await inbox.take();
  assert.equal(verified, 1);
  assert.equal(item.text, 'A new message\nwith Unicode Ж');
  const waiting = f.nextRequest();
  const second = f.send({ message: 'A second sender', verify: async () => { verified++; } });
  await waiting;
  assert.equal(verified, 1, 'waiting sender retains the text until it can hand it off');
  assert.equal(inbox.settle(randomUUID(), true), false);
  assert.equal(inbox.settle(item.id, true), true);
  assert.equal(inbox.settle(item.id, true), false);
  assert.deepEqual(await sent, { status: 'written', method: 'claude_mod', acknowledged: true });
  const next = await inbox.take();
  assert.equal(next.text, 'A second sender');
  assert.notEqual(next.id, item.id);
  assert.equal(verified, 2);
  inbox.settle(next.id, true);
  assert.equal((await second).acknowledged, true);
  const record = fs.readFileSync(f.registration, 'utf8');
  assert.ok(!record.includes(f.endpoint.token) && !record.includes('A new message'));
});

test('a sender cancelled before admission leaves no message for the next poll', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  const first = f.send();
  const claimed = await inbox.take();
  const controller = new AbortController();
  const waiting = f.nextRequest();
  let verified = false;
  const stopped = assert.rejects(f.send({ signal: controller.signal, verify: async () => { verified = true; } }),
    error => error.code === 'ABORT_ERR' && !error.deliveryUnknown);
  await waiting;
  controller.abort();
  await stopped;
  inbox.settle(claimed.id, true);
  await first;
  const third = f.send({ message: 'Still wanted' });
  const next = await inbox.take();
  assert.equal(next.text, 'Still wanted');
  assert.equal(verified, false);
  inbox.settle(next.id, true);
  await third;
});

test('a sender still waiting behind another delivery reports a busy mod and leaves nothing behind', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  const first = f.send();
  const claimed = await inbox.take();
  let verified = false;
  await assert.rejects(f.send({ timeoutMs: 300, verify: async () => { verified = true; } }),
    error => error.reason === 'target_busy' && !error.deliveryUnknown);
  assert.equal(verified, false);
  inbox.settle(claimed.id, true);
  await first;
  const third = f.send({ message: 'Still wanted' });
  const next = await inbox.take();
  assert.equal(next.text, 'Still wanted');
  inbox.settle(next.id, true);
  await third;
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

test('the mod can positively decline a taken message before submission', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  const rejected = assert.rejects(f.send(), error => error.reason === 'request_rejected' && !error.deliveryUnknown);
  const item = await inbox.take();
  assert.equal(inbox.settle(item.id, false), true);
  await rejected;
});

test('a disconnect after publication is uncertain and cannot fall back or transfer an outstanding claim', async t => {
  const f = fixture(t), first = f.open();
  await first.ready();
  const controller = new AbortController();
  const sent = assert.rejects(f.send({ signal: controller.signal }), { reason: 'delivery_unconfirmed', deliveryUnknown: true });
  const claimed = await first.take();
  assert.ok(claimed);
  controller.abort();
  await sent;
  const replacement = f.open();
  await replacement.ready();
  await first.close();
  assert.equal(replacement.settle(claimed.id, true), false);
  const next = f.send({ message: 'After reload.' });
  const item = await replacement.take();
  assert.equal(item.text, 'After reload.');
  replacement.settle(item.id, true);
  assert.equal((await next).acknowledged, true);
});

test('reloading after TLS authentication, during target verification, cuts off a stale sender', async t => {
  const f = fixture(t), first = f.open();
  await first.ready();
  const second = f.open();
  await assert.rejects(f.send({ verify: () => second.ready() }), { reason: 'target_changed' });
  await first.close();
  assert.ok(fs.existsSync(f.registration));
});
