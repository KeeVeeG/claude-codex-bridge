// Direct Connect HTTP+JSON client and agentapi CLI sender for Antigravity.
// CSRF tokens are only sent to validated loopback addresses and never written to disk.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { beforeWrite, isCancelledError, remainingMs, stopError, throwIfStopped } from '../../call-time.mjs';
import { isLocalAbsolutePath, scrubChildEnv } from '../../child-env.mjs';
import { annotateDiag, classifyStderr, diagSpan, hashRef } from '../../diagnostics.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../../node-debug.mjs';
import { failure } from '../../outcome.mjs';
import { sanitizeSingleLine } from '../../peer-framing.mjs';
import { ownerId } from '../../store.mjs';
import { resolveAntigravityExecutable, validateAntigravityMessageArgs } from './binary.mjs';

export const ANTIGRAVITY_PARTIAL_LIST_WARNING = 'Antigravity conversation listing reached its time limit; showing the newest conversations found so far.';
export const ANTIGRAVITY_STALE_LIST_WARNING = 'Antigravity did not respond in time; showing recently cached Antigravity conversations.';

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CLI_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_DISK_SCAN_CONCURRENCY = 2;
const MAX_SUBAGENT_IDS = 4_000;
const MAX_NEGATIVE_CACHE = 1_000;
const NEGATIVE_CACHE_TTL_MS = 60_000;
const MAX_KNOWN_ROOT_IDS = 200;
const PREFER_DISK_TTL_MS = 10 * 60_000;
const SNAPSHOT_TTL_MS = 60_000;
const MAX_DIR_ENTRIES = 10_000;
const MAX_DISK_PROBE_IDS = 250;
const DISK_INDEX_THRESHOLD = 30;
const OWNERSHIP_PROBE_COUNT = 3;
const PER_ID_TIMEOUT_MS = 3_000;
const SOFT_STOP_RESERVE_MS = 500;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const SURFACE_DIRS = ['antigravity', 'antigravity-ide', 'antigravity-cli'];
const UUID_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:db|db-wal|pb)$/i;
const LOOPBACK_RE = /^(localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/i;
const PRE_DELIVERY_AUTH_ERROR = /\b(?:unauthenticated|permission[_ ]?denied)\b/i;
const PRE_DELIVERY_CLI_ERROR = /(?:\b(?:missing[_ ]env|not set|ANTIGRAVITY_LS_ADDRESS|ANTIGRAVITY_CSRF_TOKEN|invalid[_ ]?argument|not[_ ]?found|failed[_ ]?precondition|unimplemented|unknown flag|flag provided but not defined|required argument|requires at least|accepts \d+ arg)\b|\busage:)/i;
const PRE_SPAWN_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'ENOEXEC', 'ENAMETOOLONG', 'E2BIG']);
const FATAL_LS_REASONS = new Set(['route_unavailable', 'access_denied', 'protocol_incompatible']);

function classifySpawnError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const isSpawnSyscall = typeof error?.syscall === 'string' && error.syscall.startsWith('spawn');
  if ((isSpawnSyscall || PRE_SPAWN_ERROR_CODES.has(code)) && !error?.killed && !error?.signal) {
    if (code === 'ENAMETOOLONG' || code === 'E2BIG') {
      return failure('Message exceeds the operating system command-line length limit for Antigravity delivery.', 'queued_message_too_long', { deliveryUnknown: false });
    }
    return failure('Antigravity executable could not be started.', 'route_unavailable', { deliveryUnknown: false });
  }
  return null;
}

export function validateLoopbackAddress(lsAddress) {
  if (typeof lsAddress !== 'string' || !lsAddress || /[\s\r\n\0]/.test(lsAddress)) {
    throw failure('Antigravity Language Server address must be a loopback host:port (localhost, 127.0.0.1, or [::1]).', 'invalid_argument');
  }
  const match = LOOPBACK_RE.exec(lsAddress);
  if (!match) {
    throw failure('Antigravity Language Server address must be a loopback host:port (localhost, 127.0.0.1, or [::1]).', 'invalid_argument');
  }
  const rawHost = match[1].toLowerCase();
  const port = Number.parseInt(match[2], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw failure('Antigravity Language Server port must be between 1 and 65535.', 'invalid_argument');
  }
  const host = rawHost === '[::1]' ? '::1' : rawHost;
  const address = `${rawHost}:${port}`;
  return { host, port, address };
}

function validateCsrfToken(csrfToken) {
  if (typeof csrfToken !== 'string' || !csrfToken.trim() || /[\r\n\0]/.test(csrfToken)) {
    throw failure('Antigravity CSRF token is missing or invalid.', 'invalid_argument');
  }
  return csrfToken;
}

function validateConversationId(conversationId) {
  if (typeof conversationId !== 'string') {
    throw failure('An explicit Antigravity conversation ID is required.', 'invalid_argument');
  }
  const trimmed = conversationId.trim();
  if (!trimmed || conversationId !== trimmed || /[\r\n\0]/.test(conversationId) || trimmed.startsWith('-')) {
    throw failure('An explicit Antigravity conversation ID is required.', 'invalid_argument');
  }
  try {
    return ownerId(trimmed);
  } catch {
    throw failure('Invalid Antigravity conversation ID.', 'invalid_argument');
  }
}

export function normalizeAntigravityStatus(runState) {
  if (runState === 'RUN_STATE_IDLE') return 'idle';
  if (runState === 'RUN_STATE_RUNNING') return 'running';
  if (runState === 'RUN_STATE_CANCELLING') return 'cancelling';
  return 'unknown';
}

function normalizeUpdatedAt(value) {
  if (typeof value === 'string') return sanitizeSingleLine(value, 64, '');
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function normalizeConversationRecord(raw, fallbackId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawId = raw.conversationId ?? raw.conversation_id ?? raw.id ?? fallbackId;
  let id;
  try {
    id = validateConversationId(rawId);
  } catch {
    return null;
  }
  const titleSource = (typeof raw.annotations?.title === 'string' && raw.annotations.title.trim())
    ? raw.annotations.title
    : (typeof raw.state?.summary === 'string' && raw.state.summary.trim())
      ? raw.state.summary
      : (typeof raw.title === 'string' ? raw.title : '');
  const runState = raw.state?.runState ?? raw.runState ?? raw.state?.status ?? raw.status;
  const projectRaw = raw.metadata?.projectId ?? raw.metadata?.project_id ?? raw.projectId ?? raw.project_id ?? raw.annotations?.projectId ?? raw.state?.projectId;
  const updatedRaw = raw.state?.updateTime ?? raw.state?.update_time ?? raw.state?.updatedAt ?? raw.state?.updated_at
    ?? raw.updateTime ?? raw.update_time ?? raw.updatedAt ?? raw.updated_at
    ?? raw.annotations?.updatedAt ?? raw.metadata?.createTime ?? raw.metadata?.create_time;
  const archived = Boolean(raw.annotations?.archived ?? raw.archived);
  const parentRaw = raw.metadata?.parentConversationId ?? raw.metadata?.parent_conversation_id
    ?? raw.parentConversationId ?? raw.parent_conversation_id;
  const isSubagent = typeof parentRaw === 'string' && parentRaw.trim().length > 0;
  return {
    conversation_id: id,
    title: sanitizeSingleLine(titleSource, 200, ''),
    status: normalizeAntigravityStatus(runState),
    archived,
    isSubagent,
    project_id: typeof projectRaw === 'string' ? sanitizeSingleLine(projectRaw, 200, '') : '',
    updated_at: normalizeUpdatedAt(updatedRaw),
  };
}

function addBoundedSet(set, value, max) {
  if (set.has(value)) return;
  set.add(value);
  while (set.size > max) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
}

function setBoundedMap(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

export function createAntigravityListState() {
  const state = {
    subagentIds: new Set(),
    archivedCache: new Map(),
    notFoundCache: new Map(),
    knownRootIds: new Set(),
    preferDiskIndexUntil: 0,
    boundConversationsDir: null,
    lastSnapshot: null,
    recordKnownRoot(id) {
      if (typeof id !== 'string') return;
      const trimmed = id.trim();
      if (!trimmed || state.subagentIds.has(trimmed)) return;
      if (state.knownRootIds.has(trimmed)) state.knownRootIds.delete(trimmed);
      state.knownRootIds.add(trimmed);
      while (state.knownRootIds.size > MAX_KNOWN_ROOT_IDS) {
        const oldest = state.knownRootIds.values().next().value;
        state.knownRootIds.delete(oldest);
      }
    },
    clearSnapshot() {
      state.lastSnapshot = null;
    },
    snapshotIfFresh(maxAgeMs = SNAPSHOT_TTL_MS) {
      if (!state.lastSnapshot || !Array.isArray(state.lastSnapshot.conversations)) return null;
      const age = performance.now() - state.lastSnapshot.capturedAt;
      if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) return null;
      return state.lastSnapshot.conversations;
    },
  };
  return state;
}

function recordSubagentId(state, id) {
  if (!state || typeof id !== 'string' || !id) return;
  state.knownRootIds.delete(id);
  state.archivedCache.delete(id);
  state.notFoundCache.delete(id);
  addBoundedSet(state.subagentIds, id, MAX_SUBAGENT_IDS);
}

function recordNegativeCache(cache, id, mtimeMs, now) {
  if (!cache || typeof id !== 'string' || !id || typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return;
  setBoundedMap(cache, id, { mtimeMs, checkedAt: now }, MAX_NEGATIVE_CACHE);
}

function hasFreshNegativeCache(cache, id, mtimeMs, now) {
  if (!cache) return false;
  const entry = cache.get(id);
  if (!entry) return false;
  if (entry.mtimeMs !== mtimeMs || now - entry.checkedAt > NEGATIVE_CACHE_TTL_MS || now < entry.checkedAt) {
    cache.delete(id);
    return false;
  }
  return true;
}

function readEnvValue(env, name, platform) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[name] === 'string' && env[name].trim()) return env[name].trim();
  if (platform === 'win32') {
    const upper = name.toUpperCase();
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === upper && typeof env[key] === 'string' && env[key].trim()) {
        return env[key].trim();
      }
    }
  }
  return '';
}

function envMatchesTargetLs(env, lsAddress, platform) {
  const envLs = readEnvValue(env, 'ANTIGRAVITY_LS_ADDRESS', platform);
  if (!envLs) return true;
  try {
    const a = validateLoopbackAddress(envLs);
    const b = validateLoopbackAddress(lsAddress);
    return a.port === b.port && (
      a.host === b.host ||
      ((a.host === 'localhost' || a.host === '127.0.0.1') && (b.host === 'localhost' || b.host === '127.0.0.1'))
    );
  } catch {
    return false;
  }
}

function stripAppDataDir(env, platform) {
  if (!env || typeof env !== 'object') return env;
  const copy = {};
  for (const key of Object.keys(env)) {
    const isAppData = platform === 'win32'
      ? key.toUpperCase() === 'ANTIGRAVITY_APP_DATA_DIR'
      : key === 'ANTIGRAVITY_APP_DATA_DIR';
    if (!isAppData) copy[key] = env[key];
  }
  return copy;
}

function candidateConversationDirs({ env, platform = process.platform } = {}) {
  if (!env || typeof env !== 'object') return { explicitAppData: false, dirs: [] };
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const rawAppData = readEnvValue(env, 'ANTIGRAVITY_APP_DATA_DIR', platform);
  if (rawAppData && isLocalAbsolutePath(rawAppData, platform)) {
    const normalized = pathMod.normalize(rawAppData);
    return { explicitAppData: true, dirs: [pathMod.join(normalized, 'conversations')] };
  }
  const home = [
    readEnvValue(env, 'USERPROFILE', platform),
    readEnvValue(env, 'HOME', platform),
  ].find(value => value && isLocalAbsolutePath(value, platform));
  if (home) {
    const normalizedHome = pathMod.normalize(home);
    return {
      explicitAppData: false,
      dirs: SURFACE_DIRS.map(surface => pathMod.join(normalizedHome, '.gemini', surface, 'conversations')),
    };
  }
  return { explicitAppData: false, dirs: [] };
}

function isSafeConversationsDir(dir, platform) {
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return false;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (platform !== 'win32' && typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    return false;
  }
  return true;
}

function scanDirCandidateIds(dir, platform) {
  if (!isSafeConversationsDir(dir, platform)) return [];
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  let dirents;
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const byId = new Map();
  const limit = Math.min(dirents.length, MAX_DIR_ENTRIES);
  for (let i = 0; i < limit; i++) {
    const entry = dirents[i];
    if (!entry || entry.isSymbolicLink() || !entry.isFile()) continue;
    const match = UUID_FILE_RE.exec(entry.name);
    if (!match) continue;
    const id = match[1].toLowerCase();
    const filePath = pathMod.join(dir, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    const prev = byId.get(id);
    if (prev === undefined || stat.mtimeMs > prev) {
      byId.set(id, stat.mtimeMs);
    }
  }
  const candidates = [];
  for (const [id, mtimeMs] of byId.entries()) {
    candidates.push({ id, mtimeMs });
  }
  candidates.sort((left, right) => (right.mtimeMs - left.mtimeMs) || left.id.localeCompare(right.id));
  return candidates;
}

function hasAnyDiskCandidate({ env, platform = process.platform } = {}) {
  const { dirs } = candidateConversationDirs({ env, platform });
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  for (const dir of dirs) {
    if (!isSafeConversationsDir(dir, platform)) continue;
    let dirents;
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const limit = Math.min(dirents.length, MAX_DIR_ENTRIES);
    for (let i = 0; i < limit; i++) {
      const entry = dirents[i];
      if (!entry || entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!UUID_FILE_RE.test(entry.name)) continue;
      try {
        const stat = fs.lstatSync(pathMod.join(dir, entry.name));
        if (stat.isFile() && !stat.isSymbolicLink()) return true;
      } catch {
        continue;
      }
    }
  }
  return false;
}

export function discoverDiskCandidateIds({ env, platform = process.platform } = {}) {
  const { explicitAppData, dirs } = candidateConversationDirs({ env, platform });
  const surfaces = [];
  const combined = new Map();
  for (const dir of dirs) {
    const candidates = scanDirCandidateIds(dir, platform);
    if (candidates.length === 0) continue;
    surfaces.push({ dir, candidates });
    for (const item of candidates) {
      const prev = combined.get(item.id);
      if (prev === undefined || item.mtimeMs > prev) {
        combined.set(item.id, item.mtimeMs);
      }
    }
  }
  const candidates = surfaces.length === 1
    ? surfaces[0].candidates
    : [...combined.entries()]
        .map(([id, mtimeMs]) => ({ id, mtimeMs }))
        .sort((left, right) => (right.mtimeMs - left.mtimeMs) || left.id.localeCompare(right.id));
  return { explicitAppData, surfaces, candidates };
}

function parseUpdatedAtMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return Number.NaN;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  return Date.parse(value);
}

function sortDiskScanRoots(entries) {
  const indexed = entries.map((entry, index) => ({
    conv: entry.conv,
    mtimeMs: entry.mtimeMs ?? 0,
    index,
    updatedMs: parseUpdatedAtMs(entry.conv.updated_at),
  }));
  indexed.sort((left, right) => {
    const leftFinite = Number.isFinite(left.updatedMs);
    const rightFinite = Number.isFinite(right.updatedMs);
    if (leftFinite && rightFinite) {
      if (right.updatedMs !== left.updatedMs) return right.updatedMs - left.updatedMs;
      if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
      return left.index - right.index;
    }
    if (leftFinite !== rightFinite) return leftFinite ? -1 : 1;
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return left.index - right.index;
  });
  return indexed.map(item => item.conv);
}

function toPublicListConversation(record) {
  const { archived: _archived, isSubagent: _isSubagent, ...visible } = record;
  return visible;
}

function isFatalLsError(error) {
  return typeof error?.reason === 'string' && FATAL_LS_REASONS.has(error.reason);
}

const NOT_FOUND_SENTINEL = Object.freeze({ __notFound: true });

async function connectRpc({ lsAddress, csrfToken, method, payload, signal, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, expectNotFound = false }) {
  throwIfStopped(signal);
  if (hasUnsafeNodeDebug()) {
    throw failure(`Node debug tracing can expose Antigravity credentials and message text. ${UNSAFE_NODE_DEBUG_ADVICE}`, 'access_denied', { deliveryUnknown: false });
  }
  const { host, port } = validateLoopbackAddress(lsAddress);
  const token = validateCsrfToken(csrfToken);
  const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
  const waitMs = Math.max(1, Math.min(timeoutMs, remainingMs(signal)));

  const result = await diagSpan({
    comp: 'antigravity',
    phase: 'ls_rpc',
    transport: 'direct',
    budget_ms: waitMs,
  }, span => new Promise((resolve, reject) => {
    let settled = false;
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

    const req = http.request({
      agent: false,
      host,
      port,
      method: 'POST',
      path: `/product.v1.ConversationService/${method}`,
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': token,
        'Content-Length': body.length,
      },
    }, res => {
      const chunks = [];
      let totalBytes = 0;
      const statusCode = res.statusCode ?? 0;
      span.annotate({ http_status: statusCode });
      res.on('data', chunk => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          span.annotate({ detail: 'ls_invalid_json' });
          finish(failure('Antigravity Language Server response exceeded the size limit.', 'protocol_incompatible'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', err => {
        span.annotate({
          ...(typeof err?.code === 'string' ? { err_code: err.code } : {}),
          detail: 'ls_connect_error',
        });
        finish(failure('Antigravity Language Server connection failed while reading the response.', 'route_unavailable'));
      });
      res.on('end', () => {
        if (settled) return;
        if (statusCode === 401 || statusCode === 403) {
          span.annotate({ detail: 'ls_access_denied' });
          return finish(failure('Antigravity Language Server denied access.', 'access_denied'));
        }
        let text;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, totalBytes));
        } catch {
          span.annotate({ detail: 'ls_invalid_json' });
          return finish(failure('Antigravity Language Server returned invalid UTF-8.', 'protocol_incompatible'));
        }
        let parsed;
        try {
          if (!text.trim()) {
            if (statusCode === 404) {
              span.annotate({ detail: 'ls_unimplemented' });
              return finish(failure('Antigravity Language Server returned an empty HTTP 404 response.', 'protocol_incompatible'));
            }
            parsed = {};
          } else {
            parsed = JSON.parse(text);
          }
        } catch {
          span.annotate({ detail: 'ls_invalid_json' });
          return finish(failure('Antigravity Language Server returned invalid JSON.', 'protocol_incompatible'));
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          span.annotate({ detail: 'ls_invalid_json' });
          return finish(failure('Antigravity Language Server returned an unexpected response shape.', 'protocol_incompatible'));
        }
        if (parsed.code === 'unimplemented') {
          span.annotate({ detail: 'ls_unimplemented' });
          return finish(failure('Antigravity Language Server does not implement the required ConversationService method.', 'protocol_incompatible'));
        }
        if (parsed.code === 'not_found') {
          if (expectNotFound) {
            span.annotate({ ok: true, lvl: 'debug', detail: 'ls_not_found' });
            return finish(null, NOT_FOUND_SENTINEL);
          }
          span.annotate({ detail: 'ls_not_found' });
          return finish(failure('The selected Antigravity conversation was not found.', 'target_unavailable', { notFound: true }));
        }
        if (parsed.code === 'unauthenticated' || parsed.code === 'permission_denied') {
          span.annotate({ detail: 'ls_access_denied' });
          return finish(failure('Antigravity Language Server denied access.', 'access_denied'));
        }
        if (statusCode === 404) {
          if (method === 'GetConversation') {
            if (expectNotFound) {
              span.annotate({ ok: true, lvl: 'debug', detail: 'ls_not_found' });
              return finish(null, NOT_FOUND_SENTINEL);
            }
            span.annotate({ detail: 'ls_not_found' });
            return finish(failure('The selected Antigravity conversation was not found.', 'target_unavailable', { notFound: true }));
          }
          span.annotate({ detail: 'ls_unimplemented' });
          return finish(failure(`Antigravity Language Server does not support ${method} (HTTP 404).`, 'protocol_incompatible'));
        }
        if (statusCode < 200 || statusCode >= 300) {
          span.annotate({ detail: 'ls_http_error' });
          const reason = statusCode === 502 || statusCode === 503 || statusCode === 504
            ? 'route_unavailable'
            : 'request_rejected';
          return finish(failure(`Antigravity Language Server rejected the request (HTTP ${statusCode}).`, reason));
        }
        finish(null, parsed);
      });
    });

    const onAbort = () => {
      if (signal?.reason?.code === 'BRIDGE_DEADLINE') {
        span.annotate({ detail: 'ls_rpc_timeout' });
      }
      finish(stopError(signal));
    };
    const timer = setTimeout(() => {
      if (!signal?.aborted) span.annotate({ detail: 'ls_rpc_timeout' });
      finish(signal?.aborted ? stopError(signal) : failure('Antigravity Language Server did not answer in time.', 'route_unverified'));
    }, waitMs);
    timer.unref?.();

    req.on('error', err => {
      if (signal?.aborted) return finish(stopError(signal));
      span.annotate({
        ...(typeof err?.code === 'string' ? { err_code: err.code } : {}),
        detail: 'ls_connect_error',
      });
      finish(failure('Antigravity Language Server is not reachable.', 'route_unavailable'));
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    req.end(body);
  }));
  if (result === NOT_FOUND_SENTINEL) {
    throw failure('The selected Antigravity conversation was not found.', 'target_unavailable', { notFound: true });
  }
  return result;
}

async function listViaRpc({ lsAddress, csrfToken, limit, signal, timeoutMs, state, metrics }) {
  const parsed = await connectRpc({
    lsAddress,
    csrfToken,
    method: 'ListConversations',
    payload: { pageSize: limit, includeArchived: false },
    signal,
    timeoutMs,
  });
  if (parsed.conversations !== undefined && !Array.isArray(parsed.conversations)) {
    throw failure('Antigravity ListConversations response has an unexpected schema.', 'protocol_incompatible');
  }
  const rawList = parsed.conversations ?? [];
  const conversations = [];
  const warnings = [];
  let skipped = 0;
  let filteredOut = 0;
  for (const item of rawList) {
    const normalized = normalizeConversationRecord(item);
    if (!normalized) {
      skipped++;
      filteredOut++;
      continue;
    }
    if (normalized.isSubagent) {
      recordSubagentId(state, normalized.conversation_id);
      filteredOut++;
      continue;
    }
    if (normalized.archived) {
      filteredOut++;
      continue;
    }
    const visible = toPublicListConversation(normalized);
    conversations.push(visible);
    state?.recordKnownRoot(visible.conversation_id);
    if (conversations.length >= limit) break;
  }
  if (metrics) {
    metrics.scanned += rawList.length;
    metrics.skipped += filteredOut;
  }
  const issues = [];
  if (skipped > 0) {
    warnings.push('Some Antigravity conversation records were malformed and omitted.');
    issues.push({ source: 'antigravity', reason: 'protocol_incompatible' });
  }
  return { conversations, warnings, ...(issues.length ? { issues } : {}) };
}

function applyScannedRecord({ record, mtimeMs, state, roots, seenRoots, now }) {
  if (record.isSubagent) {
    recordSubagentId(state, record.conversation_id);
    return;
  }
  if (record.archived) {
    state?.knownRootIds.delete(record.conversation_id);
    recordNegativeCache(state?.archivedCache, record.conversation_id, mtimeMs, now);
    return;
  }
  state?.recordKnownRoot(record.conversation_id);
  state?.archivedCache.delete(record.conversation_id);
  state?.notFoundCache.delete(record.conversation_id);
  if (!seenRoots.has(record.conversation_id)) {
    seenRoots.add(record.conversation_id);
    roots.push({ conv: toPublicListConversation(record), mtimeMs: mtimeMs ?? 0 });
  }
}

async function scanDiskBackedConversations({
  lsAddress,
  csrfToken,
  limit,
  signal,
  hardDeadline,
  startTime,
  effectiveBudgetMs,
  discovery,
  state,
  waitForIdle,
  concurrency,
}) {
  const workerCount = Math.max(1, Math.min(8, Math.trunc(concurrency || DEFAULT_DISK_SCAN_CONCURRENCY)));
  const softStopReserve = Math.min(SOFT_STOP_RESERVE_MS, Math.floor(effectiveBudgetMs * 0.25));
  const softStopAt = startTime + Math.max(1, effectiveBudgetMs - softStopReserve);
  const stopTarget = limit + 5;

  const orderedSurfaces = [...discovery.surfaces];
  if (state?.boundConversationsDir) {
    const boundIdx = orderedSurfaces.findIndex(s => s.dir === state.boundConversationsDir);
    if (boundIdx > 0) {
      const [bound] = orderedSurfaces.splice(boundIdx, 1);
      orderedSurfaces.unshift(bound);
    }
  }

  let ownedSurface = null;
  const alreadyProbed = new Set();
  const roots = [];
  const seenRoots = new Set();
  let ownershipProbeCalls = 0;
  let ownershipTimedOut = false;

  for (const surface of orderedSurfaces) {
    throwIfStopped(signal);
    if (state?.boundConversationsDir === surface.dir) {
      ownedSurface = surface;
      break;
    }
    const probeSlice = surface.candidates.slice(0, OWNERSHIP_PROBE_COUNT);
    const provisionalNotFound = [];
    let surfaceTimedOut = false;
    let surfaceOwned = false;
    for (const candidate of probeSlice) {
      throwIfStopped(signal);
      if (waitForIdle) await waitForIdle(signal);
      throwIfStopped(signal);
      const remaining = Math.min(softStopAt - performance.now(), hardDeadline - performance.now(), remainingMs(signal));
      if (remaining <= 50) {
        surfaceTimedOut = true;
        break;
      }
      ownershipProbeCalls++;
      try {
        const record = await getAntigravityConversationRecord({
          lsAddress,
          csrfToken,
          conversationId: candidate.id,
          signal,
          timeoutMs: Math.min(PER_ID_TIMEOUT_MS, remaining),
          allowArchived: true,
          expectNotFound: true,
        });
        surfaceOwned = true;
        alreadyProbed.add(candidate.id);
        applyScannedRecord({ record, mtimeMs: candidate.mtimeMs, state, roots, seenRoots, now: performance.now() });
        break;
      } catch (error) {
        throwIfStopped(signal);
        if (isFatalLsError(error)) {
          state?.clearSnapshot();
          throw error;
        }
        if (error?.reason === 'target_unavailable') {
          if (error.archived === true) {
            surfaceOwned = true;
            alreadyProbed.add(candidate.id);
            state?.knownRootIds.delete(candidate.id);
            recordNegativeCache(state?.archivedCache, candidate.id, candidate.mtimeMs, performance.now());
            break;
          }
          if (error.notFound === true) {
            provisionalNotFound.push(candidate);
            continue;
          }
        }
        if (error?.reason === 'route_unverified') {
          surfaceTimedOut = true;
          continue;
        }
        throw error;
      }
    }
    if (surfaceOwned) {
      ownedSurface = surface;
      if (state) state.boundConversationsDir = surface.dir;
      const now = performance.now();
      for (const nf of provisionalNotFound) {
        alreadyProbed.add(nf.id);
        state?.knownRootIds.delete(nf.id);
        recordNegativeCache(state?.notFoundCache, nf.id, nf.mtimeMs, now);
      }
      break;
    }
    if (surfaceTimedOut) {
      ownershipTimedOut = true;
    } else if (state?.boundConversationsDir === surface.dir) {
      state.boundConversationsDir = null;
    }
  }

  if (!ownedSurface) {
    if (ownershipTimedOut) {
      const stale = state?.snapshotIfFresh(SNAPSHOT_TTL_MS);
      if (stale) {
        return {
          owned: true,
          metrics: { scanned: ownershipProbeCalls, skipped: 0, cacheHit: true, partial: true },
          result: { conversations: stale.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
        };
      }
      throw failure('Antigravity Language Server did not answer in time.', 'route_unverified');
    }
    return { owned: false, metrics: { scanned: ownershipProbeCalls, skipped: 0, cacheHit: false, partial: false } };
  }

  const now = performance.now();
  const queue = [];
  const queuedIds = new Set(alreadyProbed);
  const diskById = new Map(ownedSurface.candidates.map(item => [item.id, item.mtimeMs]));
  const remainingProbeCap = Math.max(0, MAX_DISK_PROBE_IDS - ownershipProbeCalls);

  let cacheSkipped = 0;
  const uncachedDisk = [];
  for (const candidate of ownedSurface.candidates) {
    if (queuedIds.has(candidate.id)) continue;
    if (state?.subagentIds.has(candidate.id)) { cacheSkipped++; continue; }
    if (hasFreshNegativeCache(state?.archivedCache, candidate.id, candidate.mtimeMs, now)) { cacheSkipped++; continue; }
    if (hasFreshNegativeCache(state?.notFoundCache, candidate.id, candidate.mtimeMs, now)) { cacheSkipped++; continue; }
    uncachedDisk.push(candidate);
  }

  // 1. Check the newest uncached disk candidates first so newly created roots are never hidden by early-stop.
  const headCount = Math.min(stopTarget, uncachedDisk.length, remainingProbeCap);
  for (let i = 0; i < headCount; i++) {
    const candidate = uncachedDisk[i];
    if (queuedIds.has(candidate.id)) continue;
    queuedIds.add(candidate.id);
    queue.push(candidate);
  }

  // 2. Re-query previously known roots live (even if a burst of new subagent files appeared on disk).
  if (state?.knownRootIds?.size > 0) {
    const knownList = [...state.knownRootIds].reverse();
    for (const id of knownList) {
      if (queue.length >= remainingProbeCap) break;
      if (queuedIds.has(id) || state.subagentIds.has(id)) continue;
      queuedIds.add(id);
      queue.push({ id, mtimeMs: diskById.get(id) });
    }
  }

  // 3. Scan remaining uncached disk candidates up to MAX_DISK_PROBE_IDS.
  for (let i = headCount; i < uncachedDisk.length && queue.length < remainingProbeCap; i++) {
    const candidate = uncachedDisk[i];
    if (queuedIds.has(candidate.id)) continue;
    queuedIds.add(candidate.id);
    queue.push(candidate);
  }

  let nextIndex = 0;
  let scannedCount = ownershipProbeCalls;
  let skippedCount = cacheSkipped;
  let fatalError = null;
  let hitTimeLimit = false;
  let timeouts = 0;
  const poolController = new AbortController();
  const onParentAbort = () => poolController.abort(signal.reason);
  signal?.addEventListener('abort', onParentAbort, { once: true });
  if (signal?.aborted) onParentAbort();

  async function worker() {
    while (!fatalError && !poolController.signal.aborted) {
      if (roots.length >= stopTarget) break;
      if (nextIndex >= queue.length) break;
      if (performance.now() >= softStopAt) {
        hitTimeLimit = true;
        break;
      }
      if (waitForIdle) {
        try {
          await waitForIdle(poolController.signal);
        } catch (error) {
          if (signal?.aborted || poolController.signal.aborted) break;
          fatalError ??= error;
          poolController.abort(error);
          break;
        }
      }
      if (fatalError || poolController.signal.aborted) break;
      if (roots.length >= stopTarget) break;
      if (nextIndex >= queue.length) break;
      const nowBeforeRpc = performance.now();
      if (nowBeforeRpc >= softStopAt) {
        hitTimeLimit = true;
        break;
      }
      const remaining = Math.min(softStopAt - nowBeforeRpc, hardDeadline - nowBeforeRpc, remainingMs(signal));
      if (remaining <= 50) {
        hitTimeLimit = true;
        break;
      }
      const item = queue[nextIndex++];
      if (!item) break;
      scannedCount++;
      try {
        const record = await getAntigravityConversationRecord({
          lsAddress,
          csrfToken,
          conversationId: item.id,
          signal: poolController.signal,
          timeoutMs: Math.min(PER_ID_TIMEOUT_MS, remaining),
          allowArchived: true,
          expectNotFound: true,
        });
        if (record.isSubagent || record.archived) skippedCount++;
        applyScannedRecord({ record, mtimeMs: item.mtimeMs, state, roots, seenRoots, now: performance.now() });
      } catch (error) {
        if (signal?.aborted) break;
        if (poolController.signal.aborted && fatalError) break;
        if (isFatalLsError(error)) {
          state?.clearSnapshot();
          fatalError ??= error;
          poolController.abort(error);
          break;
        }
        if (error?.reason === 'target_unavailable') {
          skippedCount++;
          state?.knownRootIds.delete(item.id);
          if (error.archived === true) {
            recordNegativeCache(state?.archivedCache, item.id, item.mtimeMs, performance.now());
          } else if (error.notFound === true) {
            recordNegativeCache(state?.notFoundCache, item.id, item.mtimeMs, performance.now());
          }
          continue;
        }
        if (error?.reason === 'route_unverified') {
          timeouts++;
          if (performance.now() >= softStopAt) {
            hitTimeLimit = true;
            break;
          }
          continue;
        }
        if (isCancelledError(error) || error?.code === 'BRIDGE_DEADLINE') {
          fatalError ??= error;
          poolController.abort(error);
          break;
        }
      }
    }
  }

  try {
    const workers = [];
    const activeWorkers = Math.min(workerCount, Math.max(1, queue.length));
    if (queue.length > 0 && roots.length < stopTarget) {
      for (let i = 0; i < activeWorkers; i++) workers.push(worker());
      await Promise.all(workers);
    }
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
  }

  if (fatalError) throw fatalError;
  throwIfStopped(signal);

  const sorted = sortDiskScanRoots(roots);
  if (sorted.length === 0 && (hitTimeLimit || timeouts > 0)) {
    const stale = state?.snapshotIfFresh(SNAPSHOT_TTL_MS);
    if (stale) {
      return {
        owned: true,
        metrics: { scanned: scannedCount, skipped: skippedCount, cacheHit: true, partial: true },
        result: { conversations: stale.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
      };
    }
    throw failure('Antigravity Language Server did not answer in time.', 'route_unverified');
  }

  const warnings = [];
  const partial = hitTimeLimit && sorted.length < stopTarget && (nextIndex < queue.length || timeouts > 0);
  if (partial) {
    warnings.push(ANTIGRAVITY_PARTIAL_LIST_WARNING);
  }
  if (state && (warnings.length === 0 || !state.snapshotIfFresh(SNAPSHOT_TTL_MS))) {
    state.lastSnapshot = { conversations: sorted, capturedAt: performance.now() };
  }
  return {
    owned: true,
    metrics: { scanned: scannedCount, skipped: skippedCount, cacheHit: cacheSkipped > 0, partial },
    result: { conversations: sorted.slice(0, limit), warnings },
  };
}

export async function listAntigravityConversationsDirect({
  lsAddress,
  csrfToken,
  limit = 20,
  signal,
  timeoutMs,
  env,
  listState,
  waitForIdle,
  concurrency = DEFAULT_DISK_SCAN_CONCURRENCY,
  platform = process.platform,
} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw failure('limit must be an integer from 1 to 100.', 'invalid_argument');
  }

  const annotateListCounts = (result, { scanned = 0, skipped = 0, cacheHit = false, partial = false } = {}) => {
    annotateDiag({
      counts: {
        returned: result.conversations?.length ?? 0,
        scanned,
        skipped,
        cache_hit: Boolean(cacheHit),
        partial: Boolean(partial),
      },
    });
    return result;
  };

  // Calls without env preserve pure ListConversations RPC behavior.
  if (!env) {
    const metrics = { scanned: 0, skipped: 0 };
    try {
      const result = await listViaRpc({ lsAddress, csrfToken, limit, signal, timeoutMs, state: listState, metrics });
      if (listState) {
        listState.lastSnapshot = { conversations: result.conversations, capturedAt: performance.now() };
      }
      return annotateListCounts(result, { scanned: metrics.scanned, skipped: metrics.skipped, cacheHit: false, partial: false });
    } catch (error) {
      throwIfStopped(signal);
      if (isFatalLsError(error)) {
        listState?.clearSnapshot();
        throw error;
      }
      if (error?.reason === 'route_unverified') {
        const stale = listState?.snapshotIfFresh(SNAPSHOT_TTL_MS);
        if (stale) {
          return annotateListCounts(
            { conversations: stale.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
            { scanned: metrics.scanned, skipped: metrics.skipped, cacheHit: true, partial: true },
          );
        }
      }
      throw error;
    }
  }

  const state = listState ?? createAntigravityListState();
  const startTime = performance.now();
  const effectiveBudgetMs = Math.max(1, Math.min(timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS, remainingMs(signal)));
  const hardDeadline = startTime + effectiveBudgetMs;
  const preferDisk = state.preferDiskIndexUntil > performance.now();
  const matchesLs = envMatchesTargetLs(env, lsAddress, platform);
  const discoveryEnv = matchesLs ? env : stripAppDataDir(env, platform);
  const rawAppData = matchesLs ? readEnvValue(env, 'ANTIGRAVITY_APP_DATA_DIR', platform) : '';
  const hasExplicitAppData = Boolean(rawAppData && isLocalAbsolutePath(rawAppData, platform));

  let discovery = null;
  let hasDiskCandidates = false;

  if (hasExplicitAppData || preferDisk) {
    discovery = discoverDiskCandidateIds({ env: discoveryEnv, platform });
    hasDiskCandidates = discovery.surfaces.length > 0;
    const useRuleA = (discovery.explicitAppData && discovery.candidates.length > DISK_INDEX_THRESHOLD) ||
      (preferDisk && hasDiskCandidates);
    if (useRuleA) {
      const scanned = await scanDiskBackedConversations({
        lsAddress,
        csrfToken,
        limit,
        signal,
        hardDeadline,
        startTime,
        effectiveBudgetMs,
        discovery,
        state,
        waitForIdle,
        concurrency,
      });
      if (scanned.owned) return annotateListCounts(scanned.result, scanned.metrics);
      // Candidate directory is not owned by this LS; fall back to ListConversations.
      const remaining = Math.max(1, Math.min(hardDeadline - performance.now(), remainingMs(signal)));
      const fallbackMetrics = { scanned: scanned.metrics?.scanned ?? 0, skipped: scanned.metrics?.skipped ?? 0 };
      try {
        const fallback = await listViaRpc({ lsAddress, csrfToken, limit, signal, timeoutMs: remaining, state, metrics: fallbackMetrics });
        state.preferDiskIndexUntil = 0;
        state.lastSnapshot = { conversations: fallback.conversations, capturedAt: performance.now() };
        return annotateListCounts(fallback, { scanned: fallbackMetrics.scanned, skipped: fallbackMetrics.skipped, cacheHit: false, partial: false });
      } catch (error) {
        throwIfStopped(signal);
        if (isFatalLsError(error)) {
          state.clearSnapshot();
          throw error;
        }
        if (error?.reason === 'route_unverified') {
          const stale = state.snapshotIfFresh(SNAPSHOT_TTL_MS);
          if (stale) {
            return annotateListCounts(
              { conversations: stale.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
              { scanned: fallbackMetrics.scanned, skipped: fallbackMetrics.skipped, cacheHit: true, partial: true },
            );
          }
        }
        throw error;
      }
    }
  } else {
    hasDiskCandidates = hasAnyDiskCandidate({ env: discoveryEnv, platform });
  }

  // Rule B: try ListConversations first; only fall back to disk-ID scan on route_unverified timeout.
  const probeTimeoutMs = hasDiskCandidates
    ? Math.max(1, Math.min(3_500, Math.floor(effectiveBudgetMs * 0.4)))
    : effectiveBudgetMs;
  const rpcMetrics = { scanned: 0, skipped: 0 };
  try {
    const rpcResult = await listViaRpc({ lsAddress, csrfToken, limit, signal, timeoutMs: probeTimeoutMs, state, metrics: rpcMetrics });
    state.lastSnapshot = { conversations: rpcResult.conversations, capturedAt: performance.now() };
    return annotateListCounts(rpcResult, { scanned: rpcMetrics.scanned, skipped: rpcMetrics.skipped, cacheHit: false, partial: false });
  } catch (error) {
    throwIfStopped(signal);
    if (isFatalLsError(error)) {
      state.clearSnapshot();
      throw error;
    }
    if (error?.reason === 'route_unverified') {
      if (hasDiskCandidates) {
        state.preferDiskIndexUntil = performance.now() + PREFER_DISK_TTL_MS;
        discovery ??= discoverDiskCandidateIds({ env: discoveryEnv, platform });
        const scanStart = performance.now();
        const remaining = Math.min(hardDeadline - scanStart, remainingMs(signal));
        if (discovery.surfaces.length > 0 && remaining > 100) {
          const scanned = await scanDiskBackedConversations({
            lsAddress,
            csrfToken,
            limit,
            signal,
            hardDeadline,
            startTime: scanStart,
            effectiveBudgetMs: remaining,
            discovery,
            state,
            waitForIdle,
            concurrency,
          });
          if (scanned.owned) return annotateListCounts(scanned.result, scanned.metrics);
        }
      }
      const stale = state.snapshotIfFresh(SNAPSHOT_TTL_MS);
      if (stale) {
        return annotateListCounts(
          { conversations: stale.slice(0, limit), warnings: [ANTIGRAVITY_STALE_LIST_WARNING] },
          { scanned: rpcMetrics.scanned, skipped: rpcMetrics.skipped, cacheHit: true, partial: true },
        );
      }
    }
    throw error;
  }
}

export async function getAntigravityConversationRecord({
  lsAddress,
  csrfToken,
  conversationId,
  signal,
  timeoutMs,
  allowArchived = false,
  expectNotFound = false,
} = {}) {
  const validId = validateConversationId(conversationId);
  const parsed = await connectRpc({
    lsAddress,
    csrfToken,
    method: 'GetConversation',
    payload: { conversationId: validId },
    signal,
    timeoutMs,
    expectNotFound,
  });
  let candidate;
  if (Object.hasOwn(parsed, 'conversation') && parsed.conversation !== undefined) {
    if (!parsed.conversation || typeof parsed.conversation !== 'object' || Array.isArray(parsed.conversation)) {
      throw failure('Antigravity returned an unexpected conversation response shape.', 'protocol_incompatible');
    }
    candidate = parsed.conversation;
  } else {
    candidate = parsed;
  }
  const reportedId = candidate.conversationId ?? candidate.conversation_id ?? candidate.id;
  if (reportedId !== undefined && (typeof reportedId !== 'string' || reportedId !== validId)) {
    throw failure('Antigravity returned a conversation record that does not match the requested ID.', 'protocol_incompatible');
  }
  const runState = candidate.state?.runState ?? candidate.runState ?? candidate.state?.status ?? candidate.status;
  const hasRunState = typeof runState === 'string' && runState.trim().length > 0;
  const hasTitleOrSummary = [
    candidate.annotations?.title,
    candidate.state?.summary,
    candidate.title,
    candidate.summary,
  ].some(value => typeof value === 'string' && value.trim().length > 0);
  const hasTimestamp = [
    candidate.state?.updateTime,
    candidate.state?.update_time,
    candidate.state?.updatedAt,
    candidate.state?.updated_at,
    candidate.updateTime,
    candidate.update_time,
    candidate.updatedAt,
    candidate.updated_at,
    candidate.metadata?.createTime,
    candidate.metadata?.create_time,
    candidate.createTime,
    candidate.createdAt,
    candidate.created_at,
    candidate.annotations?.updatedAt,
  ].some(value => (typeof value === 'string' && value.trim().length > 0) || (typeof value === 'number' && Number.isFinite(value)));
  if (reportedId !== validId && !hasRunState && !hasTitleOrSummary && !hasTimestamp) {
    throw failure('The selected Antigravity conversation was not found.', 'target_unavailable', { notFound: true });
  }
  const normalized = normalizeConversationRecord(candidate, validId);
  if (!normalized) {
    throw failure('The selected Antigravity conversation is unavailable.', 'target_unavailable', { notFound: true });
  }
  if (normalized.archived && !allowArchived) {
    throw failure('The selected Antigravity conversation is archived.', 'target_unavailable', { archived: true });
  }
  return normalized;
}

export async function getAntigravityConversationDirect({ lsAddress, csrfToken, conversationId, signal, timeoutMs } = {}) {
  const record = await getAntigravityConversationRecord({ lsAddress, csrfToken, conversationId, signal, timeoutMs });
  const { isSubagent: _isSubagent, ...publicRecord } = record;
  return { ...publicRecord, archived: false };
}

async function probeViaGetConversation({ lsAddress, csrfToken, signal, timeoutMs, listState }) {
  let probeId = NIL_UUID;
  if (listState?.knownRootIds?.size > 0) {
    for (const id of listState.knownRootIds) probeId = id;
  }
  try {
    await getAntigravityConversationRecord({
      lsAddress,
      csrfToken,
      conversationId: probeId,
      signal,
      timeoutMs,
      allowArchived: true,
      expectNotFound: true,
    });
    return true;
  } catch (error) {
    throwIfStopped(signal);
    if (error?.reason === 'target_unavailable' && (error.notFound === true || error.archived === true)) {
      return true;
    }
    if (isFatalLsError(error)) listState?.clearSnapshot();
    throw error;
  }
}

export async function probeAntigravityLsHealth({
  lsAddress,
  csrfToken,
  signal,
  timeoutMs = 3_000,
  listState,
} = {}) {
  throwIfStopped(signal);
  const start = performance.now();
  const budget = Math.max(1, Math.min(timeoutMs, remainingMs(signal)));
  if (listState?.preferDiskIndexUntil > performance.now()) {
    return probeViaGetConversation({ lsAddress, csrfToken, signal, timeoutMs: budget, listState });
  }
  const listTimeout = Math.max(1, Math.min(Math.floor(budget * 0.6), budget));
  try {
    const parsed = await connectRpc({
      lsAddress,
      csrfToken,
      method: 'ListConversations',
      payload: { pageSize: 1, includeArchived: false },
      signal,
      timeoutMs: listTimeout,
    });
    if (parsed.conversations !== undefined && !Array.isArray(parsed.conversations)) {
      throw failure('Antigravity ListConversations response has an unexpected schema.', 'protocol_incompatible');
    }
    return true;
  } catch (error) {
    throwIfStopped(signal);
    if (error?.reason === 'route_unverified') {
      if (listState) listState.preferDiskIndexUntil = performance.now() + PREFER_DISK_TTL_MS;
      const remaining = Math.min(budget - (performance.now() - start), remainingMs(signal));
      if (remaining > 10) {
        return probeViaGetConversation({ lsAddress, csrfToken, signal, timeoutMs: remaining, listState });
      }
      throw error;
    }
    if (isFatalLsError(error)) listState?.clearSnapshot();
    throw error;
  }
}

export async function sendAntigravityMessageDirect({
  lsAddress,
  csrfToken,
  conversationId,
  title = 'Bridge message',
  text,
  binary,
  env = process.env,
  signal,
  execFileImpl = execFile,
  diagSpan: outerSpan,
} = {}) {
  throwIfStopped(signal);
  if (hasUnsafeNodeDebug()) {
    throw failure(
      `Node debug tracing can expose Antigravity credentials and message text. ${UNSAFE_NODE_DEBUG_ADVICE}`,
      'access_denied',
      { deliveryUnknown: false },
    );
  }
  const parsedAddr = validateLoopbackAddress(lsAddress);
  const token = validateCsrfToken(csrfToken);
  const validId = validateConversationId(conversationId);
  validateAntigravityMessageArgs(text, { platform: process.platform });
  if (text.startsWith('-')) {
    throw failure('Antigravity message payload cannot begin with a leading hyphen.', 'invalid_argument', { deliveryUnknown: false });
  }

  const resolved = binary ?? resolveAntigravityExecutable({ env });
  const cliKind = resolved && typeof resolved.command === 'string' &&
    path.basename(resolved.command).toLowerCase().startsWith('agentapi')
    ? 'agentapi'
    : 'agy';
  const targetRef = hashRef('target', validId);

  const executeCli = span => {
    if (!resolved || typeof resolved.command !== 'string' || !resolved.command || !Array.isArray(resolved.prefixArgs)) {
      span.annotate({ wrote: false, detail: 'cli_spawn_error' });
      throw failure('Antigravity executable (agy/agentapi) was not found.', 'route_unavailable', { deliveryUnknown: false });
    }

    const safeTitle = sanitizeSingleLine(title, 120, 'Bridge message');
    const argv = [...resolved.prefixArgs, 'send-message', `--title=${safeTitle}`, validId, text];
    validateAntigravityMessageArgs(text, { platform: process.platform, command: resolved.command, args: argv });

    const childEnv = scrubChildEnv(env);
    childEnv.ANTIGRAVITY_LS_ADDRESS = parsedAddr.address;
    childEnv.ANTIGRAVITY_CSRF_TOKEN = token;

    beforeWrite(signal);

    const annotateCliResult = ({ error, stdout = '', stderr = '', combined, wrote, detail, killedOverride }) => {
      const stdoutText = typeof stdout === 'string' ? stdout : Buffer.isBuffer(stdout) ? stdout.toString('utf8') : '';
      const stderrText = typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : '';
      const fields = {
        wrote,
        stdout_bytes: Buffer.byteLength(stdoutText, 'utf8'),
        stderr_bytes: Buffer.byteLength(stderrText, 'utf8'),
        stderr_class: classifyStderr(combined !== undefined ? combined : stderrText),
      };
      if (detail) fields.detail = detail;
      if (error) {
        if (typeof error.code === 'number' && Number.isSafeInteger(error.code)) {
          fields.exit_code = error.code;
        } else if (typeof error.code === 'string') {
          fields.err_code = error.code;
        }
        if (typeof error.signal === 'string') fields.signal = error.signal;
        if (killedOverride !== undefined) fields.killed = killedOverride;
        else if (typeof error.killed === 'boolean') fields.killed = error.killed;
      } else {
        fields.exit_code = 0;
        fields.killed = false;
      }
      span.annotate(fields);
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      let child;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(value);
      };

      const onAbort = () => {
        try { child?.kill?.(); } catch { /* best-effort kill */ }
        const deadline = signal?.reason?.code === 'BRIDGE_DEADLINE';
        span.annotate({
          wrote: true,
          killed: true,
          detail: deadline ? 'cli_timeout' : 'cli_killed',
        });
        const err = deadline
          ? failure('The Antigravity send reached its time limit after starting; delivery is unconfirmed.', 'deadline', { deliveryUnknown: true, code: 'BRIDGE_DEADLINE' })
          : failure('The Antigravity send was cancelled after starting; delivery is unconfirmed.', 'cancelled', { deliveryUnknown: true, name: 'AbortError', code: 'ABORT_ERR' });
        finish(err);
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        child = execFileImpl(
          resolved.command,
          argv,
          {
            shell: false,
            windowsHide: true,
            env: childEnv,
            signal,
            maxBuffer: MAX_CLI_BUFFER_BYTES,
            encoding: 'utf8',
          },
          (error, stdout = '', stderr = '') => {
            if (settled) return;
            if (error) {
              // Pre-spawn errors prove the process never ran.
              const preSpawn = classifySpawnError(error);
              if (preSpawn) {
                annotateCliResult({ error, stdout, stderr, wrote: false, detail: 'cli_spawn_error' });
                return finish(preSpawn);
              }
              if (signal?.aborted || isCancelledError(error) || error.killed || error.signal) {
                const deadline = signal?.reason?.code === 'BRIDGE_DEADLINE' || error.code === 'BRIDGE_DEADLINE' || error.code === 'ETIMEDOUT';
                annotateCliResult({
                  error,
                  stdout,
                  stderr,
                  wrote: true,
                  killedOverride: Boolean(error.killed || error.signal || signal?.aborted),
                  detail: deadline ? 'cli_timeout' : 'cli_killed',
                });
                return finish(
                  deadline
                    ? failure('The Antigravity send reached its time limit after starting; delivery is unconfirmed.', 'deadline', { deliveryUnknown: true, code: 'BRIDGE_DEADLINE' })
                    : failure('The Antigravity send was interrupted after starting; delivery is unconfirmed.', 'cancelled', { deliveryUnknown: true, name: 'AbortError', code: 'ABORT_ERR' }),
                );
              }
              // Non-zero exit: inspect JSON error or stderr for definite pre-delivery failure.
              let detail = '';
              try {
                const parsedErr = JSON.parse(String(stdout || '').trim() || '{}');
                const parts = [];
                if (typeof parsedErr?.code === 'string') parts.push(parsedErr.code);
                if (typeof parsedErr?.error === 'string') parts.push(parsedErr.error);
                else {
                  if (typeof parsedErr?.error?.code === 'string') parts.push(parsedErr.error.code);
                  if (typeof parsedErr?.error?.message === 'string') parts.push(parsedErr.error.message);
                }
                if (typeof parsedErr?.message === 'string') parts.push(parsedErr.message);
                detail = parts.join('\n');
              } catch { /* ignore non-JSON stdout */ }
              const combined = `${detail}\n${String(stderr || '')}`;
              if (PRE_DELIVERY_AUTH_ERROR.test(combined)) {
                annotateCliResult({ error, stdout, stderr, combined, wrote: false, detail: 'cli_pre_delivery_reject' });
                return finish(failure('Antigravity rejected the send request (permission denied or unauthenticated).', 'access_denied', { deliveryUnknown: false }));
              }
              if (PRE_DELIVERY_CLI_ERROR.test(combined)) {
                annotateCliResult({ error, stdout, stderr, combined, wrote: false, detail: 'cli_pre_delivery_reject' });
                return finish(failure('Antigravity rejected the send request before delivery.', 'request_rejected', { deliveryUnknown: false }));
              }
              annotateCliResult({ error, stdout, stderr, combined, wrote: true, detail: 'cli_nonzero_exit' });
              return finish(failure('Antigravity send exited without confirming delivery.', 'delivery_unconfirmed', { deliveryUnknown: true }));
            }

            let parsed;
            try {
              parsed = JSON.parse(String(stdout || '').trim());
            } catch {
              annotateCliResult({ stdout, stderr, wrote: true, detail: 'cli_invalid_json' });
              return finish(failure('Antigravity did not return a valid delivery confirmation.', 'delivery_unconfirmed', { deliveryUnknown: true }));
            }
            if (parsed?.response?.sendMessage?.recipientId !== validId) {
              annotateCliResult({ stdout, stderr, wrote: true, detail: 'cli_recipient_mismatch' });
              return finish(failure('Antigravity did not confirm the intended recipient for the message.', 'delivery_unconfirmed', { deliveryUnknown: true }));
            }
            annotateCliResult({ stdout, stderr, wrote: true });
            finish(null, { status: 'submitted', method: 'agentapi', recipientId: validId });
          },
        );
      } catch (spawnError) {
        span.annotate({
          wrote: false,
          ...(typeof spawnError?.code === 'string' ? { err_code: spawnError.code } : {}),
          detail: 'cli_spawn_error',
        });
        return finish(classifySpawnError(spawnError) ?? failure('Antigravity send could not be started.', 'route_unavailable', { deliveryUnknown: false }));
      }
    });
  };

  if (outerSpan) {
    outerSpan.annotate({ cli_kind: cliKind, target_ref: targetRef });
    return executeCli(outerSpan);
  }
  return diagSpan({
    comp: 'antigravity',
    phase: 'cli_exec',
    cli_kind: cliKind,
    target_ref: targetRef,
  }, executeCli);
}
