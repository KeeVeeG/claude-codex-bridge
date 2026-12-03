import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { executeBridgeTool } from '../../lib/bridge-service.mjs';
import { openDaemon } from '../../lib/codex-daemon.mjs';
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

test('ordinary bridge sends reach an idle and then a working Codex thread through loopback SSH', { timeout: 90000 }, async t => {
  assert.equal(process.platform, 'darwin');
  const sshConfig = process.env.BRIDGE_TEST_SSH_CONFIG, profile = process.env.CODEX_HOME;
  assert.ok(sshConfig && profile, 'Run via macos-ssh.sh with a private SSH config and Codex profile.');
  const idleText = 'Idle delivery ' + randomUUID(), busyText = 'Busy delivery ' + randomUUID();
  const requests = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const model = createServer(async (req, res) => {
    if (!req.url.endsWith('/responses')) { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { input } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages = input.filter(item => item.role === 'user').map(item => JSON.stringify(item.content));
    requests.push(messages);
    if (messages.some(text => text.includes(idleText))) await held;
    completeResponse(res);
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(() => { release(); model.closeAllConnections(); model.close(); });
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
  const send = (message, messageId) => executeBridgeTool('send_to_codex', { thread_id: threadId, message, message_id: messageId }, context);
  const idle = await send(idleText, randomUUID());
  assert.equal(idle.delivery.status, 'submitted');
  await until(() => requests.some(batch => batch.some(text => text.includes(idleText))), 'the idle message at the model');
  assert.equal(await status(), 'active');
  const { threads } = await executeBridgeTool('list_codex_threads', {}, context);
  assert.ok(threads.some(row => row.thread_id === threadId && row.host_id === 'ssh:bridge-mac' && row.status === 'active'));

  const busyId = randomUUID();
  const busy = await send(busyText, busyId);
  assert.equal(busy.delivery.status, 'submitted');
  assert.equal(storedDelivery(actor.stateDir, busy.delivery).receipt.turnId, storedDelivery(actor.stateDir, idle.delivery).receipt.turnId);
  assert.equal((await send(busyText, busyId)).outcome.reason, 'already_submitted');
  release();
  await until(async () => requests.some(batch => batch.some(text => text.includes(busyText))) && await status() === 'idle', 'busy input at the model');
  for (const batch of requests) assert.ok(batch.filter(text => text.includes(busyText)).length <= 1, 'duplicate busy input');

  const wrongKey = { ...context, env: { ...context.env, CLAUDE_CODEX_BRIDGE_SSH_HOST: 'bridge-wrong-key' } };
  await assert.rejects(executeBridgeTool('list_codex_threads', {}, wrongKey), /SSH|host key/i);
});
