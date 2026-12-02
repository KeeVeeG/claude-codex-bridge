import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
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
  return { stateDir, endpoint, open, registration: path.join(stateDir, 'claude-mod-inbox', `${endpoint.pid}.json`),
    send: (options = {}) => sendToClaudeMod({ stateDir, endpoint, message: 'A new message\nwith Unicode Ж', verify: async () => {}, ...options }) };
}

test('authenticated mod handoff claims a frame once and waits for the recipient to start the turn', async t => {
  const f = fixture(t), inbox = f.open();
  await inbox.ready();
  let verified = 0;
  const sent = f.send({ verify: async () => { verified++; } });
  const item = await inbox.take();
  assert.equal(verified, 1);
  assert.equal(item.text, 'A new message\nwith Unicode Ж');
  await assert.rejects(f.send(), { reason: 'target_busy' });
  assert.equal(inbox.settle(randomUUID(), true), false);
  assert.equal(inbox.settle(item.id, true), true);
  assert.equal(inbox.settle(item.id, true), false);
  assert.deepEqual(await sent, { status: 'written', method: 'claude_mod', acknowledged: true });
  const record = fs.readFileSync(f.registration, 'utf8');
  assert.ok(!record.includes(f.endpoint.token) && !record.includes('A new message'));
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
