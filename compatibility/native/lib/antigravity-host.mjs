// Ephemeral TLS 1.2 PSK local host server and dual-mode client for Antigravity.
// ANTIGRAVITY_CSRF_TOKEN and ANTIGRAVITY_LS_ADDRESS are held in memory only and NEVER persisted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { beforeWrite, remainingMs, stopError, throwIfStopped } from './call-time.mjs';
import { REASONS, failure } from './outcome.mjs';
import { ensureStateDirectory } from './state-directory.mjs';
import { isWindowsSharingError, readBoundedJson, replaceTextSync, waitForSharingRetry } from './state-files.mjs';
import { processAlive, withStateLockAsync } from './state-lock.mjs';
import { defaultStateDir } from './store.mjs';
import { resolveAntigravityExecutable } from './antigravity-binary.mjs';
import {
  getAntigravityConversationDirect,
  listAntigravityConversationsDirect,
  sendAntigravityMessageDirect,
  validateLoopbackAddress,
} from './antigravity-client.mjs';

const HOST_FILE = 'antigravity-host.json';
const MAX_HOST_BYTES = 16_384;
const MAX_HOSTS = 32;
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const HOST_ADDR = '127.0.0.1';
const TLS_TRANSPORT = {
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.2',
  ciphers: 'PSK-AES128-GCM-SHA256',
  secureOptions: crypto.constants.SSL_OP_NO_TICKET,
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[0-9a-f]{32}$/;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function retryChanged(until) {
  const remaining = until - performance.now();
  if (remaining <= 0) return false;
  Atomics.wait(sleepBuffer, 0, 0, Math.min(10, remaining));
  return true;
}

function hostChanged(message) {
  const error = new Error(message);
  error.code = 'HOST_CHANGED';
  return error;
}

function registryPaths(stateDir) {
  const directory = path.resolve(stateDir || defaultStateDir());
  return { directory, file: path.join(directory, HOST_FILE) };
}

function checkDirectory(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw failure('Antigravity host registry must use a real local state directory.', 'state_unavailable');
  }
}

function validateHostRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || record.schemaVersion !== 1) {
    throw failure('Invalid Antigravity host registry format.', 'state_unavailable');
  }
  if (!Number.isSafeInteger(record.pid) || record.pid <= 0) {
    throw failure('Antigravity host registry contains invalid PID.', 'state_unavailable');
  }
  if (!Number.isInteger(record.port) || record.port < 1 || record.port > 65535) {
    throw failure('Antigravity host registry contains invalid port.', 'state_unavailable');
  }
  if (typeof record.generation !== 'string' || !UUID_RE.test(record.generation)) {
    throw failure('Antigravity host registry contains invalid generation.', 'state_unavailable');
  }
  if (typeof record.token !== 'string' || !TOKEN_RE.test(record.token)) {
    throw failure('Antigravity host registry contains invalid PSK token.', 'state_unavailable');
  }
  if (!Number.isSafeInteger(record.publishedAt) || record.publishedAt <= 0) {
    throw failure('Antigravity host registry contains invalid timestamp.', 'state_unavailable');
  }
  return {
    schemaVersion: 1,
    pid: record.pid,
    port: record.port,
    generation: record.generation,
    token: record.token,
    publishedAt: record.publishedAt,
  };
}

function validateRegistry(value) {
  const primary = validateHostRecord(value);
  if (value.hosts === undefined) return [primary];
  if (!Array.isArray(value.hosts) || value.hosts.length >= MAX_HOSTS) {
    throw failure('Invalid Antigravity host registry candidates.', 'state_unavailable');
  }
  return [primary, ...value.hosts.map(validateHostRecord)];
}

function readRawHosts({ stateDir, signal } = {}) {
  throwIfStopped(signal);
  const { directory, file } = registryPaths(stateDir);
  try {
    checkDirectory(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const until = performance.now() + 1000;
  let observedFile = false;
  const checks = {
    found: () => { observedFile = true; },
    validate: validateRegistry,
    invalid(phase) {
      if (phase === 'open') return hostChanged('Antigravity host registry changed while opening it.');
      if (phase === 'read') return hostChanged('Antigravity host registry changed while reading it.');
      return failure({
        entry: 'Antigravity host registry entry must be a bounded regular file.',
        size: 'Antigravity host registry exceeds its size limit.',
        json: 'Invalid Antigravity host registry JSON.',
      }[phase], 'state_unavailable');
    },
  };
  const read = () => {
    throwIfStopped(signal);
    try {
      return readBoundedJson(file, MAX_HOST_BYTES, checks);
    } catch (error) {
      const changed = error.code === 'HOST_CHANGED' || (error.code === 'ENOENT' && observedFile);
      if (changed || isWindowsSharingError(error)) {
        if (signal && performance.now() < until) {
          return delay(10, undefined, { signal }).then(read, e => { throwIfStopped(signal); throw e; });
        }
        if (!signal && (changed ? retryChanged(until) : waitForSharingRetry(error, until))) return read();
      }
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  return read();
}

export async function getAntigravityHosts({ stateDir, signal } = {}) {
  const raw = await readRawHosts({ stateDir, signal });
  return raw
    .filter(host => processAlive(host.pid))
    .sort((left, right) => right.publishedAt - left.publishedAt);
}

function serializeHosts(records) {
  const candidates = records.slice(0, MAX_HOSTS);
  for (;;) {
    const primary = candidates[0];
    const serialized = `${JSON.stringify({ ...primary, hosts: candidates.slice(1) }, null, 2)}\n`;
    if (Buffer.byteLength(serialized) <= MAX_HOST_BYTES) return serialized;
    if (candidates.length === 1) throw failure('Antigravity host registry exceeds its size limit.', 'state_unavailable');
    candidates.pop();
  }
}

function sendJson(res, statusCode, payload) {
  if (res.destroyed || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': body.length,
    Connection: 'close',
  });
  res.end(body);
}

function statusForReason(reason) {
  if (reason === 'invalid_argument' || reason === 'queued_message_too_long' || reason === 'request_rejected') return 400;
  if (reason === 'access_denied') return 403;
  if (reason === 'target_unavailable') return 404;
  if (reason === 'route_unavailable' || reason === 'route_unverified') return 503;
  return 500;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_REQUEST_BYTES) {
        reject(failure('Antigravity host request exceeded the body size limit.', 'invalid_argument', { httpStatus: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => reject(failure('Antigravity host request stream failed.', 'invalid_argument', { httpStatus: 400 })));
    req.on('end', () => {
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
      } catch {
        return reject(failure('Antigravity host request is not valid UTF-8.', 'invalid_argument', { httpStatus: 400 }));
      }
      let parsed;
      try {
        parsed = text.trim() ? JSON.parse(text) : {};
      } catch {
        return reject(failure('Antigravity host request is not valid JSON.', 'invalid_argument', { httpStatus: 400 }));
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(failure('Antigravity host request body must be a JSON object.', 'invalid_argument', { httpStatus: 400 }));
      }
      resolve(parsed);
    });
  });
}

export async function startAntigravityHostServer({
  stateDir,
  lsAddress,
  csrfToken,
  binary,
  env = process.env,
  signal,
  execFileImpl,
  unref = true,
} = {}) {
  throwIfStopped(signal);
  const parsedAddr = validateLoopbackAddress(lsAddress);
  if (typeof csrfToken !== 'string' || !csrfToken.trim() || /[\r\n\0]/.test(csrfToken)) {
    throw failure('Antigravity CSRF token is missing or invalid.', 'invalid_argument');
  }

  const generation = crypto.randomUUID();
  const token = crypto.randomBytes(16).toString('hex');
  const pskKey = Buffer.from(token, 'hex');
  const sockets = new Set();
  const resolveBinary = () => binary ?? resolveAntigravityExecutable({ env });
  const { directory, file } = registryPaths(stateDir);

  const server = https.createServer({
    ...TLS_TRANSPORT,
    handshakeTimeout: 5000,
    pskCallback: (_socket, identity) => (identity === generation ? pskKey : null),
  });
  server.maxConnections = 32;

  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.setTimeout(60_000, () => socket.destroy());
  });

  server.on('request', async (req, res) => {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, reason: 'request_rejected', message: 'Method not allowed.', deliveryUnknown: false });
    }
    if (req.headers['x-bridge-generation'] !== generation) {
      return sendJson(res, 403, { ok: false, reason: 'access_denied', message: 'Invalid bridge host generation.', deliveryUnknown: false });
    }
    const url = req.url;
    if (!['/health', '/list', '/get', '/send'].includes(url)) {
      return sendJson(res, 404, { ok: false, reason: 'request_rejected', message: 'Unknown Antigravity host endpoint.', deliveryUnknown: false });
    }

    const reqController = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) reqController.abort(new Error('Antigravity host client disconnected.'));
    });

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendJson(res, error.httpStatus ?? 400, {
        ok: false,
        reason: REASONS[error.reason] ? error.reason : 'invalid_argument',
        message: error.message,
        deliveryUnknown: false,
      });
    }

    try {
      if (url === '/health') {
        const binaryAvailable = Boolean(resolveBinary());
        let lsReachable = false;
        try {
          await listAntigravityConversationsDirect({
            lsAddress: parsedAddr.address,
            csrfToken,
            limit: 1,
            signal: reqController.signal,
            timeoutMs: 3000,
          });
          lsReachable = true;
        } catch {
          lsReachable = false;
        }
        return sendJson(res, 200, { ok: true, pid: process.pid, binaryAvailable, lsReachable });
      }

      if (url === '/list') {
        const limit = body.limit === undefined ? 20 : body.limit;
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          return sendJson(res, 400, { ok: false, reason: 'invalid_argument', message: 'limit must be an integer from 1 to 100.', deliveryUnknown: false });
        }
        const result = await listAntigravityConversationsDirect({
          lsAddress: parsedAddr.address,
          csrfToken,
          limit,
          signal: reqController.signal,
        });
        return sendJson(res, 200, { ok: true, result });
      }

      if (url === '/get') {
        if (typeof body.conversationId !== 'string' || !body.conversationId.trim()) {
          return sendJson(res, 400, { ok: false, reason: 'invalid_argument', message: 'conversationId is required.', deliveryUnknown: false });
        }
        const result = await getAntigravityConversationDirect({
          lsAddress: parsedAddr.address,
          csrfToken,
          conversationId: body.conversationId,
          signal: reqController.signal,
        });
        return sendJson(res, 200, { ok: true, result });
      }

      if (url === '/send') {
        if (typeof body.conversationId !== 'string' || !body.conversationId.trim() || typeof body.text !== 'string' || !body.text.trim()) {
          return sendJson(res, 400, { ok: false, reason: 'invalid_argument', message: 'conversationId and text are required.', deliveryUnknown: false });
        }
        if (body.title !== undefined && typeof body.title !== 'string') {
          return sendJson(res, 400, { ok: false, reason: 'invalid_argument', message: 'title must be a string.', deliveryUnknown: false });
        }
        // Mandatory pre-write verification: agentapi exits 0 even for non-existent conversations.
        const target = await getAntigravityConversationDirect({
          lsAddress: parsedAddr.address,
          csrfToken,
          conversationId: body.conversationId,
          signal: reqController.signal,
        });
        const sent = await sendAntigravityMessageDirect({
          lsAddress: parsedAddr.address,
          csrfToken,
          conversationId: body.conversationId,
          title: body.title,
          text: body.text,
          binary: resolveBinary(),
          env,
          signal: reqController.signal,
          execFileImpl,
        });
        return sendJson(res, 200, { ok: true, result: { ...sent, targetStatus: target.status } });
      }
    } catch (error) {
      const reason = REASONS[error?.reason] ? error.reason : 'internal_error';
      return sendJson(res, statusForReason(reason), {
        ok: false,
        reason,
        message: error instanceof Error ? error.message : 'Antigravity host operation failed.',
        deliveryUnknown: Boolean(error?.deliveryUnknown),
      });
    }
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, HOST_ADDR, () => {
        server.off('error', reject);
        resolve();
      });
    });
    if (unref) server.unref();
    const { port } = server.address();
    const record = validateHostRecord({
      schemaVersion: 1,
      pid: process.pid,
      port,
      generation,
      token,
      publishedAt: Date.now(),
    });

    ensureStateDirectory(directory);
    checkDirectory(directory);
    await withStateLockAsync(directory, async () => {
      throwIfStopped(signal);
      if (fs.existsSync(file)) {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          throw failure('Antigravity host registry entry must be a regular file.', 'state_unavailable');
        }
      }
      const prior = await readRawHosts({ stateDir: directory, signal });
      const live = prior.filter(host => host.generation !== generation && processAlive(host.pid));
      const serialized = serializeHosts([record, ...live]);
      replaceTextSync(file, serialized);
    }, { signal });

    let closing;
    const close = () => {
      if (closing) return closing;
      closing = (async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => server.close(() => resolve()));
        try {
          if (!fs.existsSync(directory)) return;
          checkDirectory(directory);
          await withStateLockAsync(directory, async () => {
            if (!fs.existsSync(file)) return;
            const prior = await readRawHosts({ stateDir: directory });
            const remaining = prior.filter(host => host.generation !== generation && processAlive(host.pid));
            if (remaining.length === 0) {
              try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
            } else {
              replaceTextSync(file, serializeHosts(remaining));
            }
          });
        } catch {
          // Best-effort cleanup during shutdown.
        }
      })();
      return closing;
    };

    return { port, pid: process.pid, generation, close };
  } catch (error) {
    for (const socket of sockets) socket.destroy();
    try { server.close(); } catch { /* ignore */ }
    throw error;
  }
}

function requestAntigravityHost(host, endpointPath, body, { signal, timeoutMs = 15_000, mutating = false } = {}) {
  throwIfStopped(signal);
  if (mutating) beforeWrite(signal);
  const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
  const pskKey = Buffer.from(host.token, 'hex');
  const waitMs = Math.max(1, Math.min(timeoutMs, remainingMs(signal)));

  return new Promise((resolve, reject) => {
    let settled = false;
    let wrote = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) {
        req.destroy();
        reject(error);
      } else {
        resolve(value);
      }
    };

    const req = https.request({
      ...TLS_TRANSPORT,
      agent: false,
      host: HOST_ADDR,
      port: host.port,
      method: 'POST',
      path: endpointPath,
      pskCallback: () => ({ identity: host.generation, psk: pskKey }),
      // PSK authenticates both peers directly without X.509 certificates.
      checkServerIdentity: () => undefined,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        'X-Bridge-Generation': host.generation,
      },
    }, res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          finish(failure('Antigravity host response exceeded the size limit.', 'protocol_incompatible', { deliveryUnknown: wrote }));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', () => {
        finish(
          wrote
            ? failure('Antigravity host connection dropped after sending; delivery is unconfirmed.', 'delivery_unconfirmed', { deliveryUnknown: true })
            : failure('Antigravity host connection failed.', 'route_unavailable', { unreachableHost: true }),
        );
      });
      res.on('end', () => {
        if (settled) return;
        let parsed;
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
          parsed = JSON.parse(text);
        } catch {
          return finish(
            wrote
              ? failure('Antigravity host returned an unreadable confirmation after sending.', 'delivery_unconfirmed', { deliveryUnknown: true })
              : failure('Antigravity host returned invalid JSON.', 'protocol_incompatible'),
          );
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return finish(
            wrote
              ? failure('Antigravity host returned an unexpected confirmation shape.', 'delivery_unconfirmed', { deliveryUnknown: true })
              : failure('Antigravity host returned an unexpected response shape.', 'protocol_incompatible'),
          );
        }
        if (parsed.ok !== true) {
          const reason = REASONS[parsed.reason] ? parsed.reason : (wrote ? 'delivery_unconfirmed' : 'internal_error');
          const deliveryUnknown = Boolean(parsed.deliveryUnknown);
          return finish(failure(
            typeof parsed.message === 'string' && parsed.message.trim() ? parsed.message : 'Antigravity host rejected the request.',
            reason,
            { deliveryUnknown },
          ));
        }
        finish(null, parsed);
      });
    });

    const onAbort = () => {
      if (wrote) {
        const deadline = signal?.reason?.code === 'BRIDGE_DEADLINE';
        finish(
          deadline
            ? failure('The Antigravity send reached its time limit after starting; delivery is unconfirmed.', 'deadline', { deliveryUnknown: true, code: 'BRIDGE_DEADLINE' })
            : failure('The Antigravity send was cancelled after starting; delivery is unconfirmed.', 'cancelled', { deliveryUnknown: true, name: 'AbortError', code: 'ABORT_ERR' }),
        );
      } else {
        finish(stopError(signal));
      }
    };

    const timer = setTimeout(() => {
      if (wrote) {
        finish(failure('Antigravity host did not confirm delivery in time.', 'delivery_unconfirmed', { deliveryUnknown: true }));
      } else {
        finish(signal?.aborted ? stopError(signal) : failure('Antigravity host did not answer in time.', 'route_unverified'));
      }
    }, waitMs);
    timer.unref?.();

    req.on('error', () => {
      if (settled) return;
      if (signal?.aborted) return onAbort();
      if (wrote) {
        return finish(failure('Antigravity host disconnected after sending; delivery is unconfirmed.', 'delivery_unconfirmed', { deliveryUnknown: true }));
      }
      finish(failure('Antigravity host is not reachable.', 'route_unavailable', { unreachableHost: true }));
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();

    if (mutating) {
      // Wait for TLS-PSK authentication before transmitting a mutating body so connection or
      // handshake failures stay provably pre-write (deliveryUnknown: false).
      req.on('socket', socket => {
        const sendPayload = () => {
          if (settled) return;
          try {
            beforeWrite(signal);
          } catch (error) {
            return finish(error);
          }
          wrote = true;
          req.end(payload);
        };
        if (socket.encrypted && !socket.connecting) sendPayload();
        else socket.once('secureConnect', sendPayload);
      });
    } else {
      req.end(payload);
    }
  });
}

function hasDirectEnv(env) {
  return Boolean(env?.ANTIGRAVITY_LS_ADDRESS && env?.ANTIGRAVITY_CSRF_TOKEN);
}

export async function listAntigravityConversations({ stateDir, env = process.env, limit = 20, signal, antigravity } = {}) {
  throwIfStopped(signal);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw failure('limit must be an integer from 1 to 100.', 'invalid_argument');
  }
  if (antigravity?.list) {
    return antigravity.list({ limit, signal });
  }
  if (hasDirectEnv(env)) {
    return listAntigravityConversationsDirect({
      lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
      limit,
      signal,
    });
  }
  const hosts = await getAntigravityHosts({ stateDir, signal });
  if (hosts.length === 0) {
    throw failure('No live Antigravity host is registered in this bridge’s state directory.', 'route_unavailable');
  }
  const merged = new Map();
  const warnings = [];
  let succeeded = 0;
  let lastError;
  for (const host of hosts) {
    try {
      const response = await requestAntigravityHost(host, '/list', { limit }, { signal });
      const result = response.result ?? { conversations: [], warnings: [] };
      succeeded++;
      for (const conv of result.conversations ?? []) {
        if (!merged.has(conv.conversation_id)) merged.set(conv.conversation_id, conv);
      }
      for (const warning of result.warnings ?? []) {
        if (!warnings.includes(warning)) warnings.push(warning);
      }
    } catch (error) {
      throwIfStopped(signal);
      lastError = error;
    }
  }
  if (succeeded === 0) {
    throw lastError ?? failure('No registered Antigravity host answered the listing request.', 'route_unavailable');
  }
  if (lastError) {
    warnings.push('Some registered Antigravity hosts did not answer; the conversation list may be incomplete.');
  }
  return { conversations: [...merged.values()].slice(0, limit), warnings };
}

export async function getAntigravityConversation({ stateDir, env = process.env, conversationId, signal, antigravity } = {}) {
  throwIfStopped(signal);
  if (antigravity?.get) {
    return antigravity.get({ conversationId, signal });
  }
  if (hasDirectEnv(env)) {
    return getAntigravityConversationDirect({
      lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
      conversationId,
      signal,
    });
  }
  const hosts = await getAntigravityHosts({ stateDir, signal });
  if (hosts.length === 0) {
    throw failure('No live Antigravity host is registered in this bridge’s state directory.', 'route_unavailable');
  }
  let targetMissingError;
  let lastError;
  for (const host of hosts) {
    try {
      const response = await requestAntigravityHost(host, '/get', { conversationId }, { signal });
      return response.result;
    } catch (error) {
      throwIfStopped(signal);
      if (error.reason === 'target_unavailable') targetMissingError = error;
      else lastError = error;
    }
  }
  throw targetMissingError ?? lastError ?? failure('No registered Antigravity host answered the lookup request.', 'route_unavailable');
}

export async function sendToAntigravity({
  stateDir,
  env = process.env,
  conversationId,
  title = 'Bridge message',
  text,
  signal,
  antigravity,
  binary,
  execFileImpl,
} = {}) {
  throwIfStopped(signal);
  if (antigravity?.send) {
    return antigravity.send({ conversationId, title, text, signal });
  }
  if (hasDirectEnv(env)) {
    // Mandatory pre-write verification immediately before invoking agentapi send-message.
    const target = await getAntigravityConversationDirect({
      lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
      conversationId,
      signal,
    });
    const sent = await sendAntigravityMessageDirect({
      lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
      conversationId,
      title,
      text,
      binary,
      env,
      signal,
      execFileImpl,
    });
    return { ...sent, targetStatus: target.status };
  }
  const hosts = await getAntigravityHosts({ stateDir, signal });
  if (hosts.length === 0) {
    throw failure('No live Antigravity host is registered in this bridge’s state directory.', 'route_unavailable');
  }
  let chosen = hosts[0];
  if (hosts.length > 1) {
    let foundHost = null;
    let targetMissingError;
    let lastError;
    for (const host of hosts) {
      try {
        await requestAntigravityHost(host, '/get', { conversationId }, { signal });
        foundHost = host;
        break;
      } catch (error) {
        throwIfStopped(signal);
        if (error.reason === 'target_unavailable') targetMissingError = error;
        else lastError = error;
      }
    }
    if (!foundHost) {
      throw targetMissingError ?? lastError ?? failure('No registered Antigravity host could verify the selected conversation.', 'route_unavailable');
    }
    chosen = foundHost;
  }
  const response = await requestAntigravityHost(
    chosen,
    '/send',
    { conversationId, title, text },
    { signal, timeoutMs: 45_000, mutating: true },
  );
  return response.result;
}

export async function probeAntigravityHost({ stateDir, env = process.env, signal, antigravity, binary } = {}) {
  throwIfStopped(signal);
  if (antigravity?.probe) {
    return antigravity.probe({ signal });
  }
  if (hasDirectEnv(env)) {
    const binaryAvailable = Boolean(binary ?? resolveAntigravityExecutable({ env }));
    try {
      await listAntigravityConversationsDirect({
        lsAddress: env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
        limit: 1,
        signal,
        timeoutMs: 4000,
      });
      return {
        configured: true,
        reachable: true,
        mode: 'direct',
        binaryAvailable,
        detail: binaryAvailable
          ? 'Antigravity Language Server and CLI executable are available.'
          : 'Antigravity Language Server is reachable, but the agy/agentapi executable was not found.',
        reason: binaryAvailable ? undefined : 'route_unavailable',
      };
    } catch (error) {
      throwIfStopped(signal);
      return {
        configured: true,
        reachable: false,
        mode: 'direct',
        binaryAvailable,
        detail: error.message,
        reason: error.reason ?? 'route_unavailable',
      };
    }
  }

  let hosts;
  try {
    hosts = await getAntigravityHosts({ stateDir, signal });
  } catch (error) {
    throwIfStopped(signal);
    return {
      configured: true,
      reachable: false,
      mode: 'host',
      binaryAvailable: Boolean(binary ?? resolveAntigravityExecutable({ env })),
      detail: 'Saved Antigravity host records are malformed or unreadable.',
      reason: error.reason ?? 'state_unavailable',
    };
  }

  if (hosts.length === 0) {
    return {
      configured: false,
      reachable: false,
      mode: 'none',
      binaryAvailable: Boolean(binary ?? resolveAntigravityExecutable({ env })),
      detail: 'No live Antigravity host is registered in this bridge’s state directory.',
      reason: 'route_unavailable',
    };
  }

  let fallbackHealth = null;
  let lastError = null;
  for (const host of hosts) {
    try {
      const health = await requestAntigravityHost(host, '/health', {}, { signal, timeoutMs: 4000 });
      if (health.lsReachable) {
        return {
          configured: true,
          reachable: true,
          mode: 'host',
          binaryAvailable: Boolean(health.binaryAvailable),
          detail: health.binaryAvailable
            ? 'A registered Antigravity host is reachable and its CLI executable is available.'
            : 'A registered Antigravity host reached the Language Server, but the agy/agentapi executable was not found.',
          reason: health.binaryAvailable ? undefined : 'route_unavailable',
        };
      }
      fallbackHealth ??= health;
    } catch (error) {
      throwIfStopped(signal);
      lastError = error;
    }
  }

  if (fallbackHealth) {
    return {
      configured: true,
      reachable: false,
      mode: 'host',
      binaryAvailable: Boolean(fallbackHealth.binaryAvailable),
      detail: 'A registered Antigravity host is running, but its Language Server is not reachable.',
      reason: 'route_unavailable',
    };
  }
  return {
    configured: true,
    reachable: false,
    mode: 'host',
    binaryAvailable: Boolean(binary ?? resolveAntigravityExecutable({ env })),
    detail: lastError?.message ?? 'Registered Antigravity host endpoints did not answer.',
    reason: lastError?.reason ?? 'route_unavailable',
  };
}
