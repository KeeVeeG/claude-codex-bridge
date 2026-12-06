import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { executeBridgeTool } from '../../lib/bridge-service.mjs';

function answer(res, model) {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const events = [
    { type: 'message_start', message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant',
      model, content: [], stop_reason: null, stop_sequence: null, usage } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
    { type: 'message_stop' },
  ];
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

test('ordinary bridge sends reach an idle and a working Claude CLI through its native inbox', async () => {
  // Keep the Unix socket below sockaddr_un's path limit on macOS.
  const root = mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'bridge-cc-'));
  const config = path.join(root, '.claude');
  const sessionId = randomUUID(), threadId = randomUUID();
  const idle = 'idle-' + randomUUID(), busy = 'busy-' + randomUUID();
  const requests = [];
  let release, child, exited, startupError, results = 0;
  const held = new Promise(resolve => { release = resolve; });
  const model = createServer(async (req, res) => {
    if (req.url.split('?')[0] !== '/v1/messages') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const input = body.messages.filter(m => m.role === 'user').map(m => JSON.stringify(m.content));
    requests.push(input);
    if (input.some(text => text.includes(idle))) await held;
    answer(res, body.model);
  });
  async function until(check, description) {
    const end = performance.now() + 20_000;
    while (performance.now() < end) {
      if (startupError) throw startupError;
      assert.equal(child.exitCode, null, 'Claude exited before ' + description);
      if (check()) return;
      await sleep(50);
    }
    assert.fail('Timed out waiting for ' + description);
  }
  try {
    mkdirSync(config);
    writeFileSync(path.join(config, 'settings.json'), JSON.stringify({ crossSessionInbound: 'accept' }));
    await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
    // No inherited credentials, project settings, plugins, or access to a paid model.
    const env = { PATH: process.env.PATH, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
      TMPDIR: root, TEMP: root, TMP: root, CLAUDE_CONFIG_DIR: config, LC_ALL: 'C', TZ: 'UTC',
      ANTHROPIC_API_KEY: 'local-fixture', ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.address().port}`,
      HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
      DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CI: '1' };
    for (const key of ['SystemRoot', 'COMSPEC', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key];
    child = spawn('claude', ['-p', '--session-id', sessionId, '--verbose', '--input-format', 'stream-json',
      '--output-format', 'stream-json', '--tools', '', '--strict-mcp-config', '--setting-sources', 'user',
      '--system-prompt', 'Answer OK.', '--model', 'claude-sonnet-4-6'], { env, cwd: root, windowsHide: true });
    exited = new Promise(resolve => child.once('close', resolve));
    child.once('error', error => { startupError = error; });
    child.stdin.on('error', error => { startupError = error; });
    child.stderr.pipe(process.stderr, { end: false });
    createInterface({ input: child.stdout }).on('line', line => {
      try { if (JSON.parse(line).type === 'result') results++; }
      catch { startupError = new Error('Claude returned invalid stream-json output.'); }
    });
    child.stdin.write(JSON.stringify({ type: 'user', session_id: sessionId, message: { role: 'user', content: 'Begin.' } }) + '\n');
    await until(() => results > 0, 'the first turn to finish');
    const context = { env: {}, registryDir: path.join(config, 'sessions'), stateDir: path.join(root, 'state'),
      metadata: { threadId, 'x-codex-turn-metadata': JSON.stringify({ thread_id: threadId }) } };
    const send = (message, id) => executeBridgeTool('send', { app: 'claude', target_id: sessionId, message, message_id: id }, context);
    assert.equal((await send(idle, randomUUID())).delivery.status, 'submitted');
    await until(() => requests.some(batch => batch.some(text => text.includes(idle))), 'the idle handoff at the model');
    const id = randomUUID();
    assert.equal((await send(busy, id)).delivery.status, 'submitted');
    assert.equal((await send(busy, id)).outcome.reason, 'already_submitted');
    // Keep the first model response in flight beyond the bridge's entire 55 s call budget.
    await sleep(66_000);
    release();
    await until(() => requests.some(batch => batch.some(text => text.includes(busy))), 'the busy handoff at the model');
    for (const marker of [idle, busy]) {
      const inputs = requests.at(-1).filter(text => text.includes(marker));
      assert.equal(inputs.length, 1);
      assert.equal(inputs[0].split(marker).length - 1, 1);
      assert.ok(inputs[0].includes(threadId));
    }
  } finally {
    release();
    if (child) { child.stdin.end(); child.kill(); await exited; }
    model.closeAllConnections();
    model.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
