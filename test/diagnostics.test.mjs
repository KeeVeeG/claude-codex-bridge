import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { executeBridgeTool } from '../lib/bridge-service.mjs';
import { canonicalClaudeSocket, resolveClaudeCaller, resolveClaudeSession, sendToClaude, probeClaudeInbox } from '../lib/providers/claude/sessions.mjs';
import { listCodexTools, sendToCodex } from '../lib/providers/codex/desktop.mjs';
import { getMessages, getSession } from '../lib/store.mjs';
import { getCodexHosts, publishCodexHost } from '../lib/providers/codex/host.mjs';
import { encodeFrame, mockPipe, nativeFixture, messageTool } from './native-helpers.mjs';

const windowsOnly = { skip: process.platform !== 'win32' && 'Claude registry fixtures require Windows named pipes.' };
const nativeIdentityOnly = { skip: !['win32', 'darwin'].includes(process.platform) && 'Verified Claude processes require Windows or macOS.' };
const memoStart = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
const staleStart = process.platform === 'win32' ? '133700000000000001' : 'Thu Oct  8 02:03:05 2026';
const listTool = { name: 'list_threads', namespace: 'codex_app',
  inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } } };

function answer(socket, id, result) {
  socket.write(encodeFrame({ jsonrpc: '2.0', id, result }));
}

async function claudeFixture(t, onMessage, { entrypoint = 'claude-desktop', procStart = memoStart } = {}) {
  const fixture = await nativeFixture(t);
  const inbox = await mockPipe(t, { onMessage });
  const registryDir = path.join(fixture.root, 'claude-registry');
  fs.mkdirSync(registryDir);
  const record = { pid: process.pid, sessionId: randomUUID(), entrypoint, procStart,
    pidDomain: process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : process.platform,
    messagingSocketPath: inbox.pipePath, cwd: fixture.cwd, name: 'Fixture Code session' };
  const token = '1234567890abcdef'.repeat(2);
  const recordPath = path.join(registryDir, `${record.pid}.json`);
  fs.writeFileSync(recordPath, JSON.stringify(record));
  const keyHash = createHash('sha256').update(canonicalClaudeSocket(inbox.pipePath)).digest('hex');
  fs.writeFileSync(path.join(registryDir, `${record.pid}.${keyHash}.key`), JSON.stringify({
    peerToken: token, [process.platform === 'win32' ? 'procStartFt' : 'procStart']: procStart, pidDomain: record.pidDomain,
  }));
  const processProbe = async pid => pid === record.pid ? { start: memoStart } : { missing: true };
  return { ...fixture, inbox, registryDir, record, recordPath, token, processProbe };
}

test('doctor reports missing configuration without registering a host or creating state', async t => {
  const fixture = await nativeFixture(t);
  const result = await executeBridgeTool('bridge_doctor', {}, { env: {}, stateDir: fixture.stateDir,
    registryDir: path.join(fixture.root, 'absent-registry'), parentPid: 2_147_483_647 });
  assert.equal(result.application, 'unknown');
  assert.equal(result.ready, false);
  assert.equal(result.checks.find(check => check.name === 'caller').status, 'fail');
  assert.deepEqual(result.diagnosis, { reason: 'caller_invalid',
    next_action: 'Run bridge_doctor from the intended open conversation with the bridge enabled.' });
  assert.equal(result.checks.find(check => check.name === 'state_directory').status, 'warning');
  assert.equal(fs.existsSync(fixture.stateDir), false);
  assert.doesNotMatch(JSON.stringify(result), /state_directory"\s*:\s*"|pipePath|socketPath|peerToken|procStart|pidDomain/);
  assert.ok(result.checks.every(check => Object.keys(check).sort().join(',') === 'detail,name,status'));
});

test('R4O02: a pipe and startup task without per-call metadata or a verified Claude parent cannot identify the caller', windowsOnly, async t => {
  const f = await claudeFixture(t), env = { CODEX_APP_TOOLS_PIPE_PATH: `\\\\.\\pipe\\fixture-${randomUUID()}`, CODEX_THREAD_ID: 'startup-only', MULTI_AGENT_BRIDGE_DAEMON: 'off' };
  const context = { ...f, env, parentPid: 2147483647 };
  const report = await executeBridgeTool('bridge_doctor', {}, context), caller = report.checks.find(c => c.name === 'caller');
  assert.equal(caller.status, 'fail'); assert.match(caller.detail, /Codex task context/); assert.match(report.diagnosis.next_action, /conversation|task/);
  await assert.rejects(executeBridgeTool('bridge_panel', {}, context), e => e.reason === 'caller_invalid' && /Codex task context/.test(e.message));
  assert.deepEqual(getCodexHosts({ stateDir: f.stateDir }), []);
  await assert.rejects(executeBridgeTool('bridge_panel', {}, { ...context, parentPid: process.pid }), { reason: 'wrong_tool' }); // The inherited pipe does not override a verified Claude parent.
});

// The generated Claude launcher passes each optional setting as `${NAME:-}`, so an unset socket arrives as exactly "".
const claudeLauncher = JSON.parse(fs.readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8')).mcpServers['multi-agent-bridge'];
const launchedEnv = inherited => ({ ...inherited, ...Object.fromEntries(Object.entries(claudeLauncher.env)
  .map(([name, value]) => [name, value.replace(/\$\{(\w+):-([^}]*)\}/g, (_, key, fallback) => inherited[key] || fallback)])) });

test('R5G01: the generated launcher\'s empty optional socket is absence, with or without an inherited Codex pipe', windowsOnly, async t => {
  const f = await claudeFixture(t);
  assert.equal(claudeLauncher.env.CLAUDE_CODE_MESSAGING_SOCKET, '${CLAUDE_CODE_MESSAGING_SOCKET:-}');
  for (const inherited of [{}, { CODEX_APP_TOOLS_PIPE_PATH: `\\\\.\\pipe\\fixture-${randomUUID()}`, CODEX_THREAD_ID: 'startup-only' }]) {
    const env = launchedEnv({ ...inherited, MULTI_AGENT_BRIDGE_DAEMON: 'off' });
    assert.equal(env.CLAUDE_CODE_MESSAGING_SOCKET, '');
    const context = { stateDir: f.stateDir, registryDir: f.registryDir, processProbe: f.processProbe, parentPid: f.record.pid, env };
    assert.equal((await resolveClaudeCaller({ registryDir: f.registryDir, parentPid: f.record.pid, socketPath: '', probe: f.processProbe })).sessionId, f.record.sessionId);
    const report = await executeBridgeTool('bridge_doctor', {}, context);
    assert.equal(report.application, 'claude'); assert.equal(report.checks.find(c => c.name === 'caller').status, 'pass');
    assert.equal((await executeBridgeTool('list_deliveries', {}, context)).sender_id, f.record.sessionId);
    await assert.rejects(executeBridgeTool('bridge_panel', {}, context), { reason: 'wrong_tool' });
    // Only the exact empty fallback is absence: every other socket, parent, proof and stop stays fail-closed.
    const refused = async (change, reason, pattern) => assert.rejects(executeBridgeTool('list_deliveries', {}, { ...context, ...change }),
      e => e.reason === reason && (!pattern || pattern.test(e.message)));
    for (const socket of [' ', '\t', 'not-a-pipe', `${f.inbox.pipePath} `]) await refused({ env: { ...env, CLAUDE_CODE_MESSAGING_SOCKET: socket } }, 'caller_invalid', /invalid messaging socket/);
    await refused({ env: { ...env, CLAUDE_CODE_MESSAGING_SOCKET: `\\\\.\\pipe\\other-${randomUUID()}` } }, 'caller_invalid', /does not match/);
    await refused({ parentPid: 2147483647 }, 'caller_invalid');
    await refused({ processProbe: async () => ({ start: staleStart }) }, 'caller_invalid');
    await refused({ processProbe: async () => { throw Object.assign(new Error('fixture timeout'), { transient: true }); } }, 'caller_unverified');
    await refused({ processProbe: async () => { throw Object.assign(new Error('Access is denied.'), { code: 'EACCES' }); } }, 'identity_check_unavailable');
    await assert.rejects(executeBridgeTool('list_deliveries', {}, { ...context, signal: AbortSignal.abort() }), { name: 'AbortError' });
  }
  assert.equal(f.inbox.messages.length, 0);
  assert.deepEqual(getCodexHosts({ stateDir: f.stateDir }), []);
});

test('R4O03: an unsaved missing current pipe is not described as a saved earlier launch', windowsOnly, async t => {
  const f = await nativeFixture(t), env = { CODEX_APP_TOOLS_PIPE_PATH: `\\\\.\\pipe\\fixture-${randomUUID()}`, MULTI_AGENT_BRIDGE_DAEMON: 'off' };
  const report = await executeBridgeTool('bridge_doctor', {}, { env, stateDir: f.stateDir, registryDir: path.join(f.root, 'absent'), parentPid: 2147483647 });
  const detail = name => report.checks.find(c => c.name === name).detail;
  assert.match(detail('codex_registry'), /No Codex Desktop registration/);
  for (const name of ['codex_context','codex_tools']) { assert.match(detail(name), /1 endpoint is not present/); assert.doesNotMatch(detail(name), /saved|earlier launch/i); }
});

for (const entrypoint of ['claude-desktop', 'cli', 'sdk-cli']) test(`doctor validates ${entrypoint} endpoints without sending model messages and registers its verified Codex caller`, windowsOnly, async t => {
  const fixture = await claudeFixture(t, undefined, { entrypoint });
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') answer(socket, message.id, { tools: [messageTool, listTool] });
    else {
      assert.equal(message.params.tool, 'list_threads');
      answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText',
        text: JSON.stringify({ threads: [] }) }] });
    }
  } });
  const context = { env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipePath },
    metadata: { 'openai/threadId': 'doctor-context' }, stateDir: fixture.stateDir, registryDir: fixture.registryDir, processProbe: fixture.processProbe };
  const result = await executeBridgeTool('bridge_doctor', {}, context);
  assert.equal(result.application, 'codex');
  assert.equal(result.ready, true);
  assert.equal(Object.hasOwn(result, 'diagnosis'), false);
  assert.equal(result.checks.find(check => check.name === 'claude_inbox').status, 'pass');
  assert.equal(getCodexHosts({ stateDir: fixture.stateDir })[0].threadId, 'doctor-context');
  assert.equal(fs.readdirSync(fixture.stateDir).some(name => /^[a-f0-9]{64}$/.test(name)), false, 'doctor creates no message ledger');
  assert.equal(fixture.inbox.messages.length, 0, 'connectivity probe sends no auth frame or user prompt');
  assert.equal(codex.messages.filter(entry => entry.message.method === 'tools/call').length, 1);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(fixture.token));
  assert.ok(!JSON.stringify(result).includes(fixture.root));
});

test('doctor distinguishes malformed registries and unsupported native schemas safely', windowsOnly, async t => {
  const fixture = await nativeFixture(t);
  fs.mkdirSync(fixture.stateDir, { mode: 0o700 });
  fs.writeFileSync(path.join(fixture.stateDir, 'codex-host.json'), '{private malformed registry');
  const registryDir = path.join(fixture.root, 'registry-file');
  fs.writeFileSync(registryDir, 'private registry data');
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    assert.equal(message.method, 'tools/list');
    answer(socket, message.id, { tools: [{ ...messageTool, inputSchema: { properties: { threadId: {} } } }, listTool] });
  } });
  const result = await executeBridgeTool('bridge_doctor', {}, { env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipePath },
    metadata: { 'openai/threadId': 'doctor-context' }, stateDir: fixture.stateDir, registryDir });
  for (const name of ['codex_registry', 'codex_tools', 'codex_context', 'claude_registry', 'claude_inbox']) {
    assert.equal(result.checks.find(check => check.name === name).status, 'fail', name);
  }
  assert.equal(result.ready, false);
  assert.deepEqual(result.diagnosis, { reason: 'state_unavailable',
    next_action: 'Check the shared state directory and its saved Codex Desktop endpoint records.' });
  assert.doesNotMatch(JSON.stringify(result), /private malformed registry|private registry data/);
  assert.equal(fs.readFileSync(path.join(fixture.stateDir, 'codex-host.json'), 'utf8'), '{private malformed registry');
});

for (const entrypoint of ['claude-desktop', 'cli', 'sdk-cli']) test(`doctor verifies a ${entrypoint} caller without writing state`, windowsOnly, async t => {
  const fixture = await claudeFixture(t, undefined, { entrypoint });
  const result = await executeBridgeTool('bridge_doctor', {}, { env: { CLAUDE_CODE_MESSAGING_SOCKET: fixture.inbox.pipePath,
    CLAUDE_CODE_SESSION_ID: randomUUID() },
    parentPid: process.pid, stateDir: fixture.stateDir, registryDir: fixture.registryDir, processProbe: fixture.processProbe });
  assert.equal(result.application, 'claude');
  assert.equal(result.checks.find(check => check.name === 'caller').status, 'pass');
  assert.equal(result.checks.find(check => check.name === 'claude_inbox').status, 'pass');
  assert.equal(fs.existsSync(fixture.stateDir), false);
  assert.equal(fixture.inbox.messages.length, 0);
});

test('every caller and destination check asks the OS again (FB02)', nativeIdentityOnly, async t => {
  const fixture = await claudeFixture(t, undefined, { procStart: memoStart });
  const { registryDir, record } = fixture;
  let calls = 0;
  let start = memoStart;
  const probe = async () => { calls++; return { start }; };
  const resolveCaller = () => resolveClaudeCaller({ registryDir, parentPid: record.pid, socketPath: fixture.inbox.pipePath, probe });
  assert.equal((await resolveCaller()).sessionId, record.sessionId);
  assert.equal((await resolveCaller()).sessionId, record.sessionId);
  assert.equal(calls, 2, 'a confirmed caller is proved again on its next call');
  // The PID now belongs to another process: the next call sees it at once.
  start = staleStart;
  await assert.rejects(resolveCaller(), error => error.reason === 'caller_invalid' && /does not match its running process/.test(error.message));
  assert.equal(calls, 3);
  start = memoStart;
  const endpoint = await resolveClaudeSession(record.sessionId, { registryDir, probe });
  assert.equal(calls, 4);
  assert.equal((await sendToClaude({ ...endpoint, message: 'Fixture message', probe })).status, 'written');
  assert.equal(calls, 5, 'the pre-write destination check also asks the OS');
});

test('doctor warns a busy Claude caller to retry but fails a verified mismatch', nativeIdentityOnly, async t => {
  const fixture = await claudeFixture(t, undefined, { procStart: staleStart });
  let busy = true;
  let calls = 0;
  const processProbe = async () => {
    calls++;
    if (busy) throw Object.assign(new Error('fixture timeout'), { transient: true });
    return { start: memoStart };
  };
  const context = { ...claudeCaller(fixture), processProbe };
  const result = await executeBridgeTool('bridge_doctor', {}, context);
  assert.equal(result.application, 'claude');
  assert.equal(result.ready, false);
  assert.equal(calls, 3, 'doctor does not repeat the busy caller probe as an inbox check');
  const caller = result.checks.find(check => check.name === 'caller');
  assert.equal(caller.status, 'warning');
  assert.match(caller.detail, /Could not verify this Claude Code conversation in time\. Retry the same call\./);
  assert.deepEqual(result.checks.find(check => check.name === 'claude_inbox'), {
    name: 'claude_inbox', status: 'warning', detail: 'Claude inbox availability could not be verified.',
  });
  assert.deepEqual(result.diagnosis, { reason: 'caller_unverified',
    next_action: 'Run bridge_doctor again from the same conversation when it responds.' });
  assert.deepEqual(result.issues.find(issue => issue.check === 'caller'), { check: 'caller', status: 'warning', reason: 'caller_unverified' });
  busy = false;
  const mismatch = await executeBridgeTool('bridge_doctor', {}, context);
  assert.equal(mismatch.checks.find(check => check.name === 'caller').status, 'fail');
  assert.equal(mismatch.issues.find(issue => issue.check === 'caller').reason, 'caller_invalid');
  assert.equal(mismatch.diagnosis.reason, 'caller_invalid');
  assert.equal(fixture.inbox.messages.length, 0);
});

test('doctor reports a changed caller or unavailable identity check before transport findings', nativeIdentityOnly, async t => {
  const fixture = await claudeFixture(t);
  const context = claudeCaller(fixture);
  const changed = await executeBridgeTool('bridge_doctor', {}, { ...context, callerSessionId: randomUUID() });
  assert.deepEqual(changed.diagnosis, { reason: 'caller_changed',
    next_action: 'Run bridge_doctor from the conversation you intended to use.' });
  const unavailable = await executeBridgeTool('bridge_doctor', {}, { ...context,
    processProbe: async () => { throw new Error('private fixture process inspection error'); } });
  assert.deepEqual(unavailable.diagnosis, { reason: 'identity_check_unavailable',
    next_action: 'Check that the bridge can read the Claude Code process identity on this system.' });
  assert.doesNotMatch(JSON.stringify(unavailable), /private fixture/);
});

test('doctor reaches an older valid context after three removed Codex chats', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
    assert.equal(message.params.tool, 'list_threads');
    if (message.params.threadId !== 'retained-live-context') {
      socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id,
        error: { code: -32603, message: 'Codex app tool request failed' } }));
      return;
    }
    answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText', text: '{"threads":[]}' }] });
  } });
  for (const threadId of ['retained-live-context', 'removed-a', 'removed-b', 'removed-c']) {
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId });
  }
  const saved = fs.readFileSync(path.join(fixture.stateDir, 'codex-host.json'));
  const result = await executeBridgeTool('bridge_doctor', {}, { stateDir: fixture.stateDir,
    registryDir: fixture.registryDir, processProbe: fixture.processProbe, parentPid: process.pid,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: fixture.inbox.pipePath } });
  assert.equal(result.ready, true);
  assert.equal(Object.hasOwn(result, 'diagnosis'), false);
  assert.equal(result.checks.find(check => check.name === 'codex_context').status, 'pass');
  assert.deepEqual(result.checks.find(check => check.name === 'codex_daemon'), {
    name: 'codex_daemon', status: 'warning', detail: 'Codex terminal support is disabled.',
  });
  assert.deepEqual(fs.readFileSync(path.join(fixture.stateDir, 'codex-host.json')), saved);
  assert.equal(fixture.inbox.messages.length, 0);
});

test('doctor cancellation stops a stalled catalog probe after registering the caller', async t => {
  const fixture = await nativeFixture(t);
  const controller = new AbortController();
  const codex = await mockPipe(t, { framed: true, onMessage() { controller.abort('private cancellation reason'); } });
  await assert.rejects(executeBridgeTool('bridge_doctor', {}, { platform: 'win32', env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipePath },
    metadata: { 'openai/threadId': 'doctor-context' }, stateDir: fixture.stateDir,
    registryDir: path.join(fixture.root, 'absent'), signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError');
    assert.doesNotMatch(error.message, /private cancellation reason/);
    return true;
  });
  assert.equal(getCodexHosts({ stateDir: fixture.stateDir })[0].threadId, 'doctor-context');
  assert.equal(codex.messages.length, 1);
});

test('pre-cancelled transports never connect or write', async t => {
  const pipe = await mockPipe(t);
  const controller = new AbortController();
  controller.abort('private reason');
  for (const operation of [
    sendToClaude({ socketPath: pipe.pipePath, token: 'secret', message: 'no send', signal: controller.signal }),
    sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'context', threadId: 'destination', message: 'no send', signal: controller.signal }),
    probeClaudeInbox({ socketPath: pipe.pipePath, signal: controller.signal }),
  ]) {
    await assert.rejects(operation, error => {
      assert.equal(error.name, 'AbortError');
      assert.notEqual(error.deliveryUnknown, true);
      assert.doesNotMatch(error.message, /private reason/);
      return true;
    });
  }
  assert.equal(pipe.connections.length, 0);
});

test('Codex cancellation during catalog discovery sends no mutating request', async t => {
  const controller = new AbortController();
  const pipe = await mockPipe(t, { framed: true, onMessage(message) {
    assert.equal(message.method, 'tools/list');
    controller.abort();
  } });
  await assert.rejects(sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'context', threadId: 'destination',
    message: 'no send', signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError');
    assert.notEqual(error.deliveryUnknown, true);
    return true;
  });
  assert.equal(pipe.messages.length, 1);
});

test('Codex cancellation after a mutating transport write reports uncertain delivery and never retries', async t => {
  const controller = new AbortController();
  const pipe = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') answer(socket, message.id, { tools: [messageTool] });
    else controller.abort();
  } });
  await assert.rejects(sendToCodex({ pipePath: pipe.pipePath, contextThreadId: 'context', threadId: 'destination',
    message: 'may already be delivered', signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError');
    assert.equal(error.deliveryUnknown, true);
    assert.match(error.message, /may already have arrived/);
    return true;
  });
  assert.equal(pipe.messages.filter(entry => entry.message.method === 'tools/call').length, 1);
});

test('Claude cancellation after its user frame reports uncertain delivery without exposing credentials', async t => {
  const controller = new AbortController();
  const pipe = await mockPipe(t, { onMessage(message) {
    if (message.type === 'user') controller.abort('do not disclose');
  } });
  await assert.rejects(sendToClaude({ socketPath: pipe.pipePath, token: 'fixture secret', message: 'may already be delivered',
    signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError');
    assert.equal(error.deliveryUnknown, true);
    assert.doesNotMatch(error.message, /fixture secret|do not disclose/);
    return true;
  });
  assert.equal(pipe.messages.filter(entry => entry.message.type === 'user').length, 1);
});

test('cancelled bridge sends retain an uncertain ledger and reject same-ID retry', windowsOnly, async t => {
  const controller = new AbortController();
  const fixture = await claudeFixture(t, message => {
    if (message.type === 'user') controller.abort();
  });
  const context = { env: { CODEX_APP_TOOLS_PIPE_PATH: '\\\\.\\pipe\\fixture-unused-codex' },
    metadata: { 'openai/threadId': 'sender-task' }, stateDir: fixture.stateDir, registryDir: fixture.registryDir, processProbe: fixture.processProbe,
    signal: controller.signal };
  const args = { app: 'claude', target_id: fixture.record.sessionId, message: 'possible delivery', message_id: 'cancelled-send' };
  await assert.rejects(executeBridgeTool('send', args, context), error => {
    assert.equal(error.outcome.delivered, 'unknown'); assert.equal(error.outcome.retry, 'inspect');
    return error.name === 'AbortError' && error.deliveryUnknown;
  });
  const ledger = getSession({ stateDir: fixture.stateDir, threadId: 'sender-task' });
  assert.equal(getMessages(ledger)[0].status, 'uncertain');
  await assert.rejects(executeBridgeTool('send', args, { ...context, signal: undefined }), /uncertain delivery/);
  assert.equal(fixture.inbox.messages.filter(entry => entry.message.type === 'user').length, 1);
});

test('pre-cancelled bridge execution does not reserve a message or register its sender', async t => {
  const fixture = await nativeFixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(executeBridgeTool('send', { app: 'claude', target_id: 'unused', message: 'no send' }, {
    env: { CODEX_APP_TOOLS_PIPE_PATH: '\\\\.\\pipe\\fixture-unused-codex' }, metadata: { 'openai/threadId': 'sender-task' },
    stateDir: fixture.stateDir, registryDir: path.join(fixture.root, 'absent'), signal: controller.signal,
  }), { name: 'AbortError' });
  assert.equal(fs.existsSync(fixture.stateDir), false);
});

test('catalog cancellation never reports message delivery uncertainty', async t => {
  const controller = new AbortController();
  const pipe = await mockPipe(t, { framed: true, onMessage() { controller.abort(); } });
  await assert.rejects(listCodexTools(pipe.pipePath, { signal: controller.signal }), error => {
    assert.equal(error.name, 'AbortError');
    assert.notEqual(error.deliveryUnknown, true);
    return true;
  });
});

function claudeCaller(fixture) {
  return { stateDir: fixture.stateDir, registryDir: fixture.registryDir, processProbe: fixture.processProbe, parentPid: process.pid,
    env: { CLAUDE_CODE_MESSAGING_SOCKET: fixture.inbox.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    desktop: { catalogMs: 500, listMs: 400, budgetMs: 5000 } };
}

// A stalled Desktop keeps answering its catalog but never finishes list_threads, while a
// record of a long-gone launch fails instantly and would otherwise be the last error shown.
test('a stalled Desktop is reported as stalled, not hidden behind endpoints of earlier launches', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') answer(socket, message.id, { tools: [messageTool, listTool] });
  } });
  for (const threadId of ['older-context', 'latest-context']) {
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId });
  }
  const earlier = await mockPipe(t);
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: earlier.pipePath, threadId: 'earlier-launch' });
  await earlier.close();
  const context = claudeCaller(fixture);
  await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, context), error => {
    assert.match(error.message, /running but did not answer in time\. Retry the same call\. Also observed: [^.]*1 endpoint is not present\./);
    assert.doesNotMatch(error.message, /ENOENT|Last error|Open a Codex Desktop task|restart/);
    return true;
  });
  // Retry the repeatable read three times on the same pipe, not three times for each stale context.
  const calls = () => codex.messages.filter(entry => entry.message.method === 'tools/call').length;
  assert.equal(calls(), 3);
  const doctor = await executeBridgeTool('bridge_doctor', {}, context);
  const check = name => doctor.checks.find(entry => entry.name === name);
  assert.equal(check('codex_registry').status, 'pass');
  assert.match(check('codex_registry').detail, /2 present, 1 missing, 0 unverified/);
  assert.equal(check('codex_tools').status, 'pass');
  assert.equal(check('codex_context').status, 'warning');
  assert.match(check('codex_context').detail, /did not answer in time; 1 endpoint is not present/);
  assert.equal(Object.hasOwn(doctor, 'diagnosis'), false);
  assert.equal(calls(), 6);
});

test('bridge_doctor from a Codex Desktop task registers its endpoint, as the recovery advice says', async t => {
  const fixture = await nativeFixture(t);
  const codex = await mockPipe(t, { framed: true });
  const doctor = await executeBridgeTool('bridge_doctor', {}, { env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipePath, MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    metadata: { 'openai/threadId': 'doctor-context' }, stateDir: fixture.stateDir, registryDir: path.join(fixture.root, 'absent') });
  assert.deepEqual(doctor.diagnosis, { reason: 'target_unavailable',
    next_action: 'Check the Peer address in /status from a Claude Code conversation you want to reach.' });
  assert.deepEqual(getCodexHosts({ stateDir: fixture.stateDir }).map(host => [host.pipePath, host.threadId]),
    [[codex.pipePath, 'doctor-context']]);
  assert.ok(codex.messages.every(entry => entry.message.method === 'tools/list'), 'registration and diagnostics send no model message');
});

test('only endpoints of earlier launches point to opening Codex Desktop', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const earlier = await mockPipe(t);
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: earlier.pipePath, threadId: 'earlier-launch' });
  await earlier.close();
  const context = claudeCaller(fixture);
  await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex' }, context),
    /1 Codex Desktop endpoint is not present\. Open a Codex Desktop task with the bridge enabled/);
  const doctor = await executeBridgeTool('bridge_doctor', {}, context);
  assert.deepEqual(doctor.diagnosis, { reason: 'route_unavailable',
    next_action: 'Run bridge_doctor from an open Codex Desktop task with the bridge enabled to register its endpoint.' });
});

test('doctor diagnoses incompatible Desktop tools only when its caller needs the route', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const app = await mockPipe(t, { framed: true, onMessage(message, socket) {
    assert.equal(message.method, 'tools/list');
    answer(socket, message.id, { tools: [listTool] });
  } });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: app.pipePath, threadId: 'doctor-context' });
  const outbound = await executeBridgeTool('bridge_doctor', {}, claudeCaller(fixture));
  assert.equal(outbound.ready, false);
  assert.deepEqual(outbound.diagnosis, { reason: 'protocol_incompatible',
    next_action: 'Check that Codex Desktop exposes the bridge’s supported app tools.' });
  const reverse = await executeBridgeTool('bridge_doctor', {}, { ...claudeCaller(fixture),
    env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' }, metadata: { 'openai/threadId': 'terminal-doctor' } });
  assert.equal(reverse.ready, false, 'legacy ready checks both sides');
  assert.equal(Object.hasOwn(reverse, 'diagnosis'), false);
  assert.equal(reverse.checks.find(check => check.name === 'codex_context').detail,
    'Codex Desktop: 1 endpoint lacked compatible local tools.');
  assert.equal(fixture.inbox.messages.length, 0);
});

test('legacy doctor readiness stays false without the reverse route, but a one-way sender gets no repair', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const context = { stateDir: fixture.stateDir, registryDir: fixture.registryDir, processProbe: fixture.processProbe,
    metadata: { 'openai/threadId': 'terminal-doctor' }, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } };
  const doctor = await executeBridgeTool('bridge_doctor', {}, context);
  assert.equal(doctor.ready, false);
  assert.equal(Object.hasOwn(doctor, 'diagnosis'), false);
  const codex = doctor.checks.filter(check => check.name.startsWith('codex_'));
  assert.match(codex.find(check => check.name === 'codex_registry').detail, /No Codex Desktop registration/);
  assert.match(codex.find(check => check.name === 'codex_daemon').detail, /terminal support is disabled/);
  assert.doesNotMatch(codex.map(check => check.detail).join(' '), /retry|restart|open|run|install/i);
  const noSsh = await executeBridgeTool('bridge_doctor', {}, { ...context, platform: 'darwin' });
  assert.equal(noSsh.ready, false);
  assert.equal(Object.hasOwn(noSsh, 'diagnosis'), false);
  assert.equal(noSsh.checks.find(check => check.name === 'codex_registry').detail, 'No valid Codex SSH alias is configured on macOS.');
  assert.equal(fixture.inbox.messages.length, 0);
  assert.equal(fs.existsSync(fixture.stateDir), false);
});

test('doctor distinguishes an unsupported registered inbox key from a missing address', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const key = path.join(fixture.registryDir, fs.readdirSync(fixture.registryDir).find(name => name.endsWith('.key')));
  fs.writeFileSync(key, JSON.stringify({ ...JSON.parse(fs.readFileSync(key, 'utf8')), peerToken: 'unsupported-fixture' }));
  const report = await executeBridgeTool('bridge_doctor', {}, { ...claudeCaller(fixture),
    metadata: { 'openai/threadId': 'codex-fixture' }, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' } });
  assert.deepEqual(report.diagnosis, { reason: 'target_unavailable', next_action: 'Update the bridge to a version that supports this Claude Code release.' });
  assert.equal(fixture.inbox.messages.length, 0);
});

test('doctor does not blame the reverse route when Claude inbox verification is inconclusive', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const doctor = await executeBridgeTool('bridge_doctor', {}, { stateDir: fixture.stateDir, registryDir: fixture.registryDir,
    metadata: { 'openai/threadId': 'terminal-doctor' }, env: { MULTI_AGENT_BRIDGE_DAEMON: 'off' },
    processProbe: async () => { throw Object.assign(new Error('fixture timeout'), { transient: true }); } });
  assert.equal(doctor.ready, false);
  assert.deepEqual(doctor.issues.find(issue => issue.check === 'claude_inbox'),
    { check: 'claude_inbox', status: 'warning', reason: 'target_unverified' });
  assert.equal(Object.hasOwn(doctor, 'diagnosis'), false);
  assert.equal(fixture.inbox.messages.length, 0);
});

test('a send reuses the context Desktop accepted earlier even while chat discovery stalls', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  let stalled = false;
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
    if (message.params.tool !== 'list_threads') return answer(socket, message.id, { success: true, contentItems: [] });
    if (!stalled) answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText',
      text: JSON.stringify({ threads: [{ id: 'target-task', kind: 'codex', title: 'Target' }] }) }] });
  } });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'host-context' });
  const context = claudeCaller(fixture);
  const listed = await executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, context);
  assert.deepEqual(listed.conversations.map(chat => chat.id), ['target-task']);
  stalled = true;
  // Diagnosing the stall must not cost the context that sends still work with.
  await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex', limit: 5 }, context), /did not answer in time/);
  assert.equal((await executeBridgeTool('bridge_doctor', {}, context)).checks
    .find(entry => entry.name === 'codex_context').status, 'warning');
  const sent = await executeBridgeTool('send', { app: 'codex', target_id: 'target-task', transport: 'desktop',
    message: 'Arrives while discovery stalls.' }, context);
  assert.equal(sent.delivery.status, 'submitted');
  const calls = codex.messages.filter(entry => entry.message.method === 'tools/call').map(entry => entry.message.params);
  assert.deepEqual(calls.map(call => call.tool), [...Array(7).fill('list_threads'), 'send_message_to_thread']);
  assert.equal(calls.at(-1).threadId, 'host-context');
  assert.equal(codex.messages.filter(entry => entry.message.method === 'tools/list').length, 4,
    'each call reads the catalog once and hands it to the tool call');
});

test('a Desktop that fails discovery without naming a cause is not reported as a refused saved context (E06)', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
    socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Codex app tool request failed' } }));
  } });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'saved-context' });
  await assert.rejects(executeBridgeTool('list_conversations', { app: 'codex' }, claudeCaller(fixture)), error => {
    assert.match(error.message, /^Codex Desktop unavailable: Codex Desktop failed the discovery request\. Restart Codex Desktop, then retry the same call\./);
    assert.doesNotMatch(error.message, /did not accept the saved task context|app tool request failed/);
    assert.equal(error.reason, 'internal_error');
    return true;
  });
});

test('a wait the budget cut short is reported as unchecked, not as a stalled Desktop', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [messageTool, listTool] });
    // A slow Desktop build refuses the removed context, then answers the valid one only after the
    // budget is spent. Its 1.4 s answer starts after the 200 ms refusal, so the cut never races it.
    if (message.params.threadId === 'removed-context') setTimeout(() => answer(socket, message.id, { success: false, contentItems: [] }), 200);
    else setTimeout(() => answer(socket, message.id, { success: true,
      contentItems: [{ type: 'inputText', text: '{"threads":[]}' }] }), 1400);
  } });
  for (const threadId of ['valid-context', 'removed-context']) {
    publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId });
  }
  const doctor = await executeBridgeTool('bridge_doctor', {}, { ...claudeCaller(fixture),
    desktop: { catalogMs: 1000, listMs: 1450, budgetMs: 1500 } });
  const check = doctor.checks.find(entry => entry.name === 'codex_context');
  assert.equal(check.status, 'warning');
  assert.match(check.detail, /^Codex Desktop: 1 saved endpoint record could not be checked within 1\.5 s; 1 discovery request failed\.$/);
  assert.equal(Object.hasOwn(doctor, 'diagnosis'), false);
});

test('CA04: a Desktop without host-pinned sends can still return local discovery with an issue', windowsOnly, async t => {
  const fixture = await claudeFixture(t);
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (message.method === 'tools/list') return answer(socket, message.id, { tools: [listTool] });
    assert.equal(message.params.tool, 'list_threads');
    answer(socket, message.id, { success: true, contentItems: [{ type: 'inputText', text: '{"threads":[{"id":"local-id","kind":"codex"}]}' }] });
  } });
  publishCodexHost({ stateDir: fixture.stateDir, pipePath: codex.pipePath, threadId: 'saved' });
  const context = claudeCaller(fixture), result = await executeBridgeTool('list_conversations', { app: 'codex' }, context);
  assert.deepEqual(result.conversations.map(row => row.id), ['local-id']);
  assert.ok(result.issues.some(issue => issue.source === 'desktop' && issue.reason === 'protocol_incompatible'));
  await assert.rejects(executeBridgeTool('send', { app: 'codex', target_id: 'local-id', transport: 'desktop', message: 'fixture' }, context), { reason: 'protocol_incompatible' });
});
