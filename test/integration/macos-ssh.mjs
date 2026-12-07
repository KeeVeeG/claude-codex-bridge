import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { executeBridgeTool } from '../../lib/bridge-service.mjs';
import { openDaemon } from '../../lib/providers/codex/daemon.mjs';
import { storedDelivery } from '../public-helpers.mjs';
import { sshActor } from '../ssh-helpers.mjs';

async function until(check, description) {
  const end = performance.now() + 20000;
  while (performance.now() < end) {
    if (await check()) return;
    await sleep(100);
  }
  assert.fail('Timed out waiting for ' + description);
}

function completeResponse(res) {
  const id = 'resp_' + randomUUID();
  const item = { id: 'msg_' + randomUUID(), role: 'assistant', type: 'message', status: 'completed',
    content: [{ type: 'output_text', text: 'OK' }] };
  const events = [
    { type: 'response.created', response: { id, model: 'test-model', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, model: 'test-model', status: 'completed', output: [item],
      usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''));
}

test('ordinary bridge sends reach idle and working Codex threads and survive a minute in the native queue', { timeout: 180000 }, async t => {
  assert.equal(process.platform, 'darwin');
  const sshConfig = process.env.BRIDGE_TEST_SSH_CONFIG, profile = process.env.CODEX_HOME;
  assert.ok(sshConfig && profile, 'Run via macos-ssh.sh with a private SSH config and Codex profile.');
  const idleText = 'Idle delivery ' + randomUUID(), busyText = 'Busy delivery ' + randomUUID();
  const requests = [];
  let held, release;
  function holdModel() {
    held = new Promise(resolve => { release = resolve; });
  }
  const model = createServer(async (req, res) => {
    if (!req.url.endsWith('/responses')) { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { input } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages = input.filter(item => item.role === 'user').map(item => JSON.stringify(item.content));
    requests.push(messages);
    await held;
    completeResponse(res);
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(() => { release?.(); model.closeAllConnections(); model.close(); });
  writeFileSync(path.join(profile, 'config.toml'), `model = "test-model"
model_provider = "fixture"
[model_providers.fixture]
name = "Offline test"
base_url = "http://127.0.0.1:${model.address().port}/v1"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
`);
  const actor = await sshActor(t, { alias: 'bridge-mac' });
  const daemon = spawn('codex', ['app-server', '--listen', 'unix://'], { cwd: actor.cwd, stdio: ['ignore', 'ignore', 'inherit'],
    env: { PATH: process.env.PATH, HOME: profile, CODEX_HOME: profile, OPENAI_API_KEY: 'offline-fixture',
      HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: 'localhost,127.0.0.1' } });
  t.after(() => daemon.kill());
  await until(() => existsSync(path.join(profile, 'app-server-control', 'app-server-control.sock')), 'Codex control socket');
  const control = await openDaemon({ command: 'codex' });
  t.after(() => control.close());
  const { thread } = await control.request('thread/start', { cwd: actor.cwd, ephemeral: false, approvalPolicy: 'never', sandbox: 'read-only' });
  const threadId = thread.id;
  const status = async () => (await control.request('thread/read', { threadId, includeTurns: false })).thread.status.type;
  // Persist one completed turn so this is an already-loaded recipient when the bridge first connects.
  await control.request('turn/start', { threadId, input: [{ type: 'text', text: 'Warm up the offline fixture.' }] });
  await until(async () => requests.length > 0 && await status() === 'idle', 'an idle thread');

  const context = { ...actor.context, sshSpawn: (exe, args, opts) => spawn(exe, ['-F', sshConfig, ...args], opts) };
  const send = (message, messageId) => executeBridgeTool('send', { app: 'codex', target_id: threadId, message, message_id: messageId }, context);
  holdModel();
  const idle = await send(idleText, randomUUID());
  assert.equal(idle.delivery.status, 'submitted');
  await until(() => requests.some(batch => batch.some(text => text.includes(idleText))), 'the idle message at the model');
  assert.equal(await status(), 'active');
  const { conversations } = await executeBridgeTool('list_conversations', { app: 'codex' }, context);
  assert.ok(conversations.some(row => row.id === threadId && row.host_id === 'ssh:bridge-mac' && row.status === 'active'));

  const busyId = randomUUID();
  const busy = await send(busyText, busyId);
  assert.equal(busy.delivery.status, 'submitted');
  assert.equal(storedDelivery(actor.stateDir, busy.delivery).receipt.turnId, storedDelivery(actor.stateDir, idle.delivery).receipt.turnId);
  assert.equal((await send(busyText, busyId)).outcome.reason, 'already_submitted');
  release();
  await until(async () => requests.some(batch => batch.some(text => text.includes(busyText))) && await status() === 'idle', 'busy input at the model');
  for (const batch of requests) assert.ok(batch.filter(text => text.includes(busyText)).length <= 1, 'duplicate busy input');

  const requestsBeforeReview = requests.length;
  holdModel();
  await control.request('review/start', { threadId, target: { type: 'custom', instructions: 'Review the prior reply.' }, delivery: 'inline' });
  await until(() => requests.length > requestsBeforeReview, 'the blocked review request');
  const queuedId = randomUUID(), queuedText = 'Queued delivery ' + randomUUID();
  const sendStarted = performance.now();
  const queued = await send(queuedText, queuedId);
  assert.ok(performance.now() - sendStarted < 55_000, 'Codex acknowledged before the bridge deadline');
  assert.equal(queued.delivery.status, 'submitted');
  assert.equal(queued.delivery.accepted_into_queue, true);

  // The sender has returned and closed its SSH connection. Keep Codex busy beyond the entire call deadline.
  await sleep(62_000);
  assert.equal(await status(), 'active');
  assert.ok(requests.every(batch => batch.every(text => !text.includes(queuedText))));
  const queue = await control.request('thread/queue/list', { threadId });
  const expectedQueueId = storedDelivery(actor.stateDir, queued.delivery).receipt.queueId;
  assert.deepEqual(queue.data.map(item => [item.id, item.clientUserMessageId]), [[expectedQueueId, queuedId]]);
  release();
  await until(async () => requests.some(batch => batch.some(text => text.includes(queuedText))) && await status() === 'idle', 'automatic queued delivery');
  const turns = await control.request('thread/turns/list', { threadId, limit: 8, itemsView: 'full' });
  const copies = turns.data.flatMap(turn => turn.items).filter(item => item.type === 'userMessage'
    && item.content.some(input => input.type === 'text' && input.text.includes(queuedText)));
  assert.equal(copies.length, 1, 'exactly one queued user message reached the Codex transcript');
  const replay = await send(queuedText, queuedId);
  assert.equal(replay.outcome.reason, 'already_submitted');
  assert.equal(replay.delivery.accepted_into_queue, true);

  const wrongKey = { ...context, env: { ...context.env, MULTI_AGENT_BRIDGE_SSH_HOST: 'bridge-wrong-key' } };
  await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex' }, wrongKey), /SSH|host key/i);
});
