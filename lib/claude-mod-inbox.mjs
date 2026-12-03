import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { constants, randomUUID } from 'node:crypto';
import { beforeWrite, remainingMs, stopError, throwIfStopped } from './call-time.mjs';
import { ensureStateDirectory, resolveStateDirectory } from './state-directory.mjs';
import { readBoundedJson, replaceTextSync } from './state-files.mjs';
import { processAlive, withStateLockAsync } from './state-lock.mjs';
import { failure } from './outcome.mjs';

// The registration is an address only. The native window's existing private inbox token
// authenticates both TLS peers. A stale/replaced port cannot receive plaintext or forge a receipt.
const transport = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'PSK-AES128-GCM-SHA256',
  secureOptions: constants.SSL_OP_NO_TICKET };
const HOST = '127.0.0.1';
const MAX_BYTES = 1_048_576;
const MAX_CONNECTIONS = 16;
const POLL_MS = 8_000;
const LEASE_MS = 24_000;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const badState = () => failure('The Claude mod inbox registration could not be verified.', 'state_unavailable');
const uncertain = () => failure('The Claude mod did not confirm whether a turn took the message. Inspect the receiving chat before sending again.',
  'delivery_unconfirmed', { deliveryUnknown: true });

function directory(stateDir, create) {
  const root = resolveStateDirectory(stateDir);
  const dir = path.join(root, 'claude-mod-inbox');
  if (create) {
    ensureStateDirectory(root);
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw badState(); }
  }
  let stat;
  try { stat = fs.lstatSync(dir); } catch (error) { if (!create && error.code === 'ENOENT') return null; throw badState(); }
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
    (process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) throw badState();
  return dir;
}

function registration(dir, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw badState();
  const file = path.join(dir, `${pid}.json`);
  try {
    return readBoundedJson(file, 8192, { invalid: badState, validate(value) {
      if (!value || value.pid !== pid || !Number.isSafeInteger(value.owner) || value.owner <= 0 ||
        typeof value.window !== 'string' || typeof value.generation !== 'string' || !uuid.test(value.generation) ||
        !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) throw badState();
      return value;
    } });
  } catch (error) { if (error.code === 'ENOENT') return null; throw badState(); }
}

function windowIdentity({ pid, sessionId, procStart, pidDomain }) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !sessionId || !procStart ||
    ![sessionId, procStart, pidDomain].every(v => typeof v === 'string' && v.length <= 256)) throw badState();
  // Use only verified registry fields, separately from anything read from a mod registration.
  return Buffer.from(JSON.stringify([pid, sessionId, procStart, pidDomain])).toString('base64url');
}

function secret(endpoint) {
  if (typeof endpoint.token !== 'string' || !/^[0-9a-f]{32}$/.test(endpoint.token)) throw badState();
  return Buffer.from(endpoint.token, 'hex');
}

function publish(dir, record) {
  let retained = 0;
  for (const file of fs.readdirSync(dir)) {
    if (!/^[1-9]\d{0,9}\.json$/.test(file)) continue;
    const pid = Number.parseInt(file, 10);
    if (pid === record.pid) continue;
    try {
      const old = registration(dir, pid);
      if (!old) continue;
      if (!processAlive(old.owner) || !processAlive(pid)) {
        fs.unlinkSync(path.join(dir, file));
        continue;
      }
    } catch { /* Leave unverifiable or unremovable entries alone; they still count. */ }
    retained++;
  }
  if (retained >= 256) throw failure('Too many Claude mod inboxes are registered.', 'server_busy');
  replaceTextSync(path.join(dir, `${record.pid}.json`), JSON.stringify(record));
}

function reply(res, status) {
  res.writeHead(status, { 'Content-Length': 0, Connection: 'close' });
  res.end();
}

/** One recipient MCP owns this listener. Only a long poll from its actual mod publishes it. */
export function createClaudeModInbox(stateDir, endpoint) {
  const window = windowIdentity(endpoint);
  const key = secret(endpoint);
  const generation = randomUUID();
  const sockets = new Set();
  const pending = new Set();
  let dir, startup, server, active, waiter, lease = 0, closed = false;

  // Wait with headers only. Each sender rechecks the exact window after its 100 Continue
  // and may cancel before its turn without transmitting or leaving a message behind.
  function admit() {
    if (closed || active || !pending.size || performance.now() > lease) return;
    active = pending.values().next().value;
    pending.delete(active);
    active.res.writeContinue();
  }

  function offer() {
    if (!waiter || !active || active.text === undefined || active.taken) return;
    active.taken = true;
    const item = { id: active.id, text: active.text };
    delete active.text;
    waiter(item);
  }

  async function start() {
    dir = directory(stateDir, true);
    server = https.createServer({ ...transport, handshakeTimeout: 5000,
      pskCallback: (_socket, identity) => identity === generation ? key : null });
    server.maxConnections = MAX_CONNECTIONS;
    server.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.setTimeout(55_000, () => socket.destroy());
    });
    server.on('request', (_req, res) => reply(res, 400));
    server.on('checkContinue', (req, res) => {
      if (closed || req.method !== 'POST' || req.url !== '/' || req.headers['x-bridge-window'] !== window) return reply(res, 409);
      if (!active && !pending.size && performance.now() > lease) return reply(res, 404);
      if (pending.size >= MAX_CONNECTIONS - 1) return reply(res, 429);
      const length = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(length) || length < 1 || length > MAX_BYTES || req.headers['transfer-encoding']) return reply(res, 400);
      const slot = { id: randomUUID(), res, taken: false };
      pending.add(slot);
      res.once('close', () => {
        pending.delete(slot);
        if (active === slot) { active = undefined; admit(); }
      });
      req.on('error', () => res.destroy());
      const chunks = [];
      let size = 0;
      req.on('data', chunk => {
        size += chunk.length;
        if (active !== slot || size > length) { res.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (active !== slot || res.destroyed) return;
        if (size !== length) return reply(res, 400);
        try { slot.text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)); }
        catch { return reply(res, 400); }
        offer();
      });
      admit();
    });
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, HOST, () => { server.off('error', reject); resolve(); });
      });
      server.unref();
      await withStateLockAsync(dir, () => {
        if (!closed) {
          publish(dir, { pid: endpoint.pid, owner: process.pid, window, generation, port: server.address().port });
          lease = performance.now() + LEASE_MS;
        }
      });
    } catch (error) {
      server.close();
      for (const socket of sockets) socket.destroy();
      throw error.reason ? error : badState();
    }
  }

  function ready() {
    if (closed) throw failure('The Claude mod receiver has closed.', 'target_changed');
    return startup ??= start().catch(error => { startup = undefined; throw error; });
  }
  return {
    ready,
    async take({ signal } = {}) {
      throwIfStopped(signal);
      if (closed) return null;
      await ready();
      throwIfStopped(signal);
      if (closed) return null;
      if (waiter) throw failure('The Claude mod already has an outstanding receive.', 'target_busy');
      lease = performance.now() + LEASE_MS;
      admit();
      return new Promise((resolve, reject) => {
        const done = (item, error) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          waiter = undefined;
          if (error) reject(error); else resolve(item);
        };
        const abort = () => done(null, stopError(signal));
        const timer = setTimeout(() => done(null), Math.min(POLL_MS, remainingMs(signal)));
        waiter = done;
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort(); else offer();
      });
    },
    settle(id, accepted) {
      if (!active?.taken || active.id !== id || typeof accepted !== 'boolean') return false;
      const slot = active;
      active = undefined;
      reply(slot.res, accepted ? 200 : 403);
      admit();
      return true;
    },
    async close() {
      closed = true;
      waiter?.(null);
      if (!startup) return;
      try { await startup; } catch { return; }
      server.close();
      for (const socket of sockets) socket.destroy();
      await withStateLockAsync(dir, () => {
        if (registration(dir, endpoint.pid)?.generation === generation) fs.unlinkSync(path.join(dir, `${endpoint.pid}.json`));
      });
    },
  };
}

/** A missing live receiver may use the native route. After the body is written only an
 * authenticated positive or negative reply settles it. A disconnect never triggers fallback. */
export async function sendToClaudeMod({ stateDir, endpoint, message, signal, verify, timeoutMs = 50_000 }) {
  throwIfStopped(signal);
  const dir = directory(stateDir, false);
  if (!dir) return null;
  const record = registration(dir, endpoint.pid);
  if (!record || record.window !== windowIdentity(endpoint) || !processAlive(record.owner)) return null;
  const key = secret(endpoint);
  const length = Buffer.byteLength(message);
  if (!length || length > MAX_BYTES || !message.isWellFormed()) throw failure('Message exceeds the Claude mod inbox limits.', 'invalid_argument');
  return new Promise((resolve, reject) => {
    let writing = false, finished = false, verifying = false, authenticated = false;
    const req = https.request({ ...transport, agent: false, host: HOST, port: record.port, method: 'POST',
      pskCallback: () => ({ identity: record.generation, psk: key }),
      // PSK authentication proves the peer. There is intentionally no X.509 hostname/certificate.
      checkServerIdentity: () => undefined,
      headers: { Expect: '100-continue', 'Content-Length': length, 'X-Bridge-Window': record.window } });
    const failConnection = () => failure('Could not authenticate the selected Claude mod inbox.', 'target_unverified');
    const abort = () => finish(writing ? uncertain() : stopError(signal));
    // An authenticated sender still without its 100 Continue is waiting behind earlier deliveries.
    const timer = setTimeout(() => finish(writing ? uncertain() : authenticated && !verifying
      ? failure('The Claude mod is still handling earlier bridge deliveries. Nothing was sent.', 'target_busy') : failConnection()),
    Math.min(timeoutMs, remainingMs(signal)));
    req.on('socket', socket => socket.once('secureConnect', () => { authenticated = true; }));
    function finish(error, value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      req.destroy();
      if (error) reject(error); else resolve(value);
    }
    req.on('error', error => {
      if (!writing && !verifying && error.code === 'ECONNREFUSED') return finish(null, null);
      finish(writing ? uncertain() : failConnection());
    });
    req.on('response', res => {
      res.resume();
      if (writing && res.statusCode === 200) return finish(null, { status: 'written', method: 'claude_mod', acknowledged: true });
      if (res.statusCode === 403) return finish(failure('The Claude mod declined the message; no turn took it.', 'request_rejected'));
      if (writing) return finish(uncertain());
      if (res.statusCode === 404) return finish(null, null);
      if (res.statusCode === 429) return finish(failure('The Claude mod cannot accept another bridge delivery yet.', 'target_busy'));
      finish(failConnection());
    });
    req.on('continue', async () => {
      if (finished || verifying) return;
      verifying = true;
      try {
        await verify();
        if (finished) return;
        if (registration(dir, endpoint.pid)?.generation !== record.generation) throw failure('The Claude mod was reloaded before delivery.', 'target_changed');
        beforeWrite(signal);
        writing = true;
        req.end(message);
      } catch (error) { finish(writing ? uncertain() : error); }
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort(); else req.flushHeaders();
  });
}
