// Pure Node.js HTTP+JSON client for OpenCode v2 local service endpoints (anomalyco/opencode@v2.5.0).
import crypto from 'node:crypto';
import { beforeWrite, throwIfStopped } from '../../call-time.mjs';
import { failure } from '../../outcome.mjs';
import { sanitizeSingleLine } from '../../peer-framing.mjs';
import {
  fetchBounded,
  probeOpenCodeService,
  readBoundedText,
  resolveLiveOpenCodeService,
} from './service.mjs';

export { probeOpenCodeService };

export const OPENCODE_SESSION_ID_RE = /^ses_[A-Za-z0-9_-]{1,200}$/;

const MAX_LIST_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_SINGLE_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_READ_TIMEOUT_MS = 8_000;
const DEFAULT_WRITE_TIMEOUT_MS = 15_000;
const MAX_EPOCH_MS = 8.64e15;

export function deterministicPromptId(messageId) {
  if (typeof messageId !== 'string' || !messageId.trim()) {
    throw failure('A non-empty message ID is required for OpenCode delivery.', 'invalid_argument');
  }
  const stripped = messageId.replace(/[^A-Za-z0-9]/g, '');
  const suffix = stripped || crypto.createHash('sha256').update(messageId).digest('hex').slice(0, 32);
  return `msg_bridge_${suffix}`;
}

function validEpochMs(value) {
  if (!Number.isFinite(value)) return null;
  const truncated = Math.trunc(value);
  return truncated > 0 && truncated <= MAX_EPOCH_MS ? truncated : null;
}

export function parseEpochMsOrNull(value) {
  if (typeof value === 'number') return validEpochMs(value);
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return validEpochMs(numeric);
    return validEpochMs(Date.parse(trimmed));
  }
  return null;
}

function normalizeUpdatedAt(entry) {
  const raw = entry?.time?.updated ?? entry?.updated_at ?? entry?.updatedAt ??
    entry?.time?.created ?? entry?.created_at ?? entry?.createdAt;
  const ms = parseEpochMsOrNull(raw);
  return ms !== null ? new Date(ms).toISOString() : '';
}

function normalizeSessionEntry(entry, activeMap = {}) {
  const id = entry.id;
  const isRunning = activeMap?.[id]?.type === 'running';
  const explicitStatus = typeof entry.status === 'string' && ['running', 'idle'].includes(entry.status) ? entry.status : null;
  return {
    id,
    title: sanitizeSingleLine(entry.title, 512, '').toWellFormed(),
    status: isRunning ? 'running' : (explicitStatus ?? 'idle'),
    cwd: sanitizeSingleLine(entry.location?.directory ?? entry.directory ?? entry.cwd ?? '', 4096, '').toWellFormed(),
    project_id: sanitizeSingleLine(entry.projectID ?? entry.project_id ?? '', 512, '').toWellFormed(),
    updated_at: normalizeUpdatedAt(entry),
  };
}

function isHiddenOrInvalidSession(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
  if (typeof entry.id !== 'string' || !OPENCODE_SESSION_ID_RE.test(entry.id)) return true;
  if (entry.parentID !== undefined && entry.parentID !== null && entry.parentID !== '') return true;
  if (entry.time?.archived !== undefined && entry.time?.archived !== null && entry.time?.archived !== false && entry.time?.archived !== 0) return true;
  if (entry.archived === true) return true;
  return false;
}

function buildHeaders(service, { jsonBody = false } = {}) {
  const headers = { Accept: 'application/json' };
  if (jsonBody) headers['Content-Type'] = 'application/json';
  if (service.authHeader) headers.Authorization = service.authHeader;
  return headers;
}

async function readJsonResponse(response, maxBytes, signal) {
  const text = await readBoundedText(response, maxBytes, signal);
  if (!text.trim()) return null;
  return JSON.parse(text);
}

function classifyReadFetchError(error, signal) {
  throwIfStopped(signal);
  if (error?.code === 'OPENCODE_TIMEOUT') {
    return failure('OpenCode local service did not respond in time.', 'route_unverified');
  }
  if (error?.code === 'OPENCODE_REDIRECT') {
    return failure('OpenCode service attempted an HTTP redirect, which is refused.', 'route_unverified');
  }
  return failure('OpenCode local service is unreachable.', 'route_unavailable');
}

function classifyReadStatus(status, { notFoundReason = 'protocol_incompatible', notFoundDetail = 'OpenCode endpoint was not found; upgrade to OpenCode v2 (@opencode/cli >= 2.0).' } = {}) {
  if (status >= 300 && status < 400) {
    return failure('OpenCode service attempted an HTTP redirect, which is refused.', 'route_unverified');
  }
  if (status === 401 || status === 403) {
    return failure('OpenCode service rejected authentication credentials.', 'route_unverified');
  }
  if (status === 404) {
    return failure(notFoundDetail, notFoundReason);
  }
  if (status === 400) {
    return failure('OpenCode rejected the request parameters.', 'invalid_argument');
  }
  if (status === 503) {
    return failure('OpenCode service is still starting; retry shortly.', 'route_unavailable');
  }
  return failure('OpenCode local service returned an error.', 'route_unavailable');
}

/**
 * List root, non-archived OpenCode sessions along with live running/idle status.
 */
export async function listOpenCodeSessions({
  env = process.env,
  limit = 20,
  cursor,
  signal,
  opencode,
  fetchImpl,
  fallbackToOsHome,
} = {}) {
  throwIfStopped(signal);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw failure('limit must be an integer from 1 to 100.', 'invalid_argument');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !cursor.trim() || cursor.length > 512)) {
    throw failure('Invalid OpenCode pagination cursor.', 'invalid_argument');
  }

  if (opencode?.list) {
    const res = await opencode.list({ limit, cursor, signal });
    const rawItems = Array.isArray(res?.conversations) ? res.conversations
      : Array.isArray(res?.data) ? res.data : [];
    const activeMap = res?.active && typeof res.active === 'object' ? res.active : {};
    const conversations = [];
    for (const entry of rawItems) {
      if (isHiddenOrInvalidSession(entry)) continue;
      conversations.push(normalizeSessionEntry(entry, activeMap));
    }
    const rawNext = res?.nextCursor ?? res?.next_cursor ?? res?.cursor?.next ?? null;
    const nextCursor = typeof rawNext === 'string' && rawNext.trim() ? rawNext.trim() : null;
    return {
      conversations,
      nextCursor,
      warnings: Array.isArray(res?.warnings) ? [...res.warnings] : [],
    };
  }

  const service = await resolveLiveOpenCodeService({ env, signal, opencode, fetchImpl, fallbackToOsHome });
  const params = new URLSearchParams({
    parentID: 'null',
    archived: 'false',
    order: 'desc',
    limit: String(limit),
  });
  if (cursor) params.set('cursor', cursor.trim());

  const headers = buildHeaders(service);
  const effectiveFetch = service.fetchImpl ?? globalThis.fetch;

  const [sessionsRes, activeRes] = await Promise.all([
    fetchBounded(`${service.origin}/api/session?${params.toString()}`, {
      method: 'GET',
      headers,
      signal,
      timeoutMs: DEFAULT_READ_TIMEOUT_MS,
      fetchImpl: effectiveFetch,
    }).catch(error => { throw classifyReadFetchError(error, signal); }),
    fetchBounded(`${service.origin}/api/session/active`, {
      method: 'GET',
      headers,
      signal,
      timeoutMs: DEFAULT_READ_TIMEOUT_MS,
      fetchImpl: effectiveFetch,
    }).catch(error => {
      throwIfStopped(signal);
      return { ok: false, status: 0, error };
    }),
  ]);

  if (sessionsRes.status !== 200) {
    throw classifyReadStatus(sessionsRes.status);
  }
  if (activeRes.status === 401 || activeRes.status === 403) {
    throw classifyReadStatus(activeRes.status);
  }

  let sessionsBody;
  try {
    sessionsBody = await readJsonResponse(sessionsRes, MAX_LIST_RESPONSE_BYTES, signal);
  } catch (error) {
    throwIfStopped(signal);
    throw failure('OpenCode returned an unreadable session list.', 'protocol_incompatible');
  }

  const rawItems = Array.isArray(sessionsBody) ? sessionsBody
    : (sessionsBody && typeof sessionsBody === 'object' && Array.isArray(sessionsBody.data) ? sessionsBody.data : null);
  if (!rawItems) {
    throw failure('OpenCode returned an incompatible session list payload.', 'protocol_incompatible');
  }

  let activeMap = {};
  if (activeRes.status === 200) {
    try {
      const activeBody = await readJsonResponse(activeRes, MAX_SINGLE_RESPONSE_BYTES, signal);
      if (activeBody && typeof activeBody === 'object' && !Array.isArray(activeBody)) {
        const candidate = activeBody.data && typeof activeBody.data === 'object' && !Array.isArray(activeBody.data)
          ? activeBody.data
          : activeBody;
        activeMap = candidate;
      }
    } catch (error) {
      throwIfStopped(signal);
    }
  }

  const conversations = [];
  for (const entry of rawItems) {
    if (isHiddenOrInvalidSession(entry)) continue;
    conversations.push(normalizeSessionEntry(entry, activeMap));
  }

  const rawNext = sessionsBody && typeof sessionsBody === 'object' && !Array.isArray(sessionsBody)
    ? sessionsBody.cursor?.next
    : null;
  const nextCursor = typeof rawNext === 'string' && rawNext.trim() ? rawNext.trim() : null;

  return { conversations, nextCursor, warnings: [] };
}

/**
 * Look up a single OpenCode session by exact ID to verify existence, parentID (subagent), and archived state.
 */
export async function getOpenCodeSession({
  sessionId,
  env = process.env,
  signal,
  opencode,
  fetchImpl,
  fallbackToOsHome,
} = {}) {
  throwIfStopped(signal);
  if (typeof sessionId !== 'string' || !OPENCODE_SESSION_ID_RE.test(sessionId)) {
    throw failure('Invalid OpenCode session ID.', 'invalid_argument');
  }

  if (opencode?.get) {
    const raw = await opencode.get({ sessionId, signal });
    if (!raw || typeof raw !== 'object') {
      throw failure('The selected OpenCode session was not found.', 'target_unavailable');
    }
    if (raw.session && typeof raw.session === 'object') {
      const data = raw.session;
      return {
        session: normalizeSessionEntry({ ...data, id: data.id ?? sessionId }),
        isChild: Boolean(raw.isChild ?? data.parentID),
        isArchived: Boolean(raw.isArchived ?? data.time?.archived ?? data.archived),
      };
    }
    return {
      session: normalizeSessionEntry({ ...raw, id: raw.id ?? sessionId }),
      isChild: Boolean(raw.parentID),
      isArchived: Boolean(raw.time?.archived || raw.archived === true),
    };
  }

  const service = await resolveLiveOpenCodeService({ env, signal, opencode, fetchImpl, fallbackToOsHome });
  const effectiveFetch = service.fetchImpl ?? globalThis.fetch;
  let response;
  try {
    response = await fetchBounded(`${service.origin}/api/session/${encodeURIComponent(sessionId)}`, {
      method: 'GET',
      headers: buildHeaders(service),
      signal,
      timeoutMs: DEFAULT_READ_TIMEOUT_MS,
      fetchImpl: effectiveFetch,
    });
  } catch (error) {
    throw classifyReadFetchError(error, signal);
  }

  if (response.status !== 200) {
    throw classifyReadStatus(response.status, {
      notFoundReason: 'target_unavailable',
      notFoundDetail: 'The selected OpenCode session was not found.',
    });
  }

  let body;
  try {
    body = await readJsonResponse(response, MAX_SINGLE_RESPONSE_BYTES, signal);
  } catch (error) {
    throwIfStopped(signal);
    throw failure('OpenCode returned an unreadable session record.', 'protocol_incompatible');
  }

  const data = body && typeof body === 'object' && !Array.isArray(body) &&
    body.data && typeof body.data === 'object' && !Array.isArray(body.data)
    ? body.data
    : body;

  if (!data || typeof data !== 'object' || Array.isArray(data) || data.id !== sessionId) {
    throw failure('OpenCode returned a mismatched or incompatible session record.', 'protocol_incompatible');
  }

  const isChild = Boolean(data.parentID !== undefined && data.parentID !== null && data.parentID !== '');
  const isArchived = Boolean(
    (data.time?.archived !== undefined && data.time?.archived !== null && data.time?.archived !== false && data.time?.archived !== 0) ||
    data.archived === true,
  );

  return {
    session: normalizeSessionEntry(data),
    isChild,
    isArchived,
  };
}

function classifyConflictError(body, rawText) {
  const parts = [];
  if (body && typeof body === 'object') {
    for (const candidate of [body.code, body.type, body.message, body.error, body.error?.code, body.error?.type, body.error?.message]) {
      if (typeof candidate === 'string') parts.push(candidate);
    }
  }
  if (typeof rawText === 'string' && rawText) parts.push(rawText.slice(0, 512));
  const combined = parts.join(' ');
  if (/\b(?:archived|closed|deleted|inactive|ended)\b/i.test(combined)) {
    return failure('The selected OpenCode session is closed or archived.', 'target_unavailable');
  }
  return failure('OpenCode rejected this message due to a conflicting message ID.', 'id_conflict');
}

/**
 * Queue an idempotent prompt into an OpenCode v2 session via POST /api/session/:id/prompt.
 */
export async function sendOpenCodePrompt({
  sessionId,
  messageId,
  text,
  metadata,
  env = process.env,
  signal,
  opencode,
  fetchImpl,
  fallbackToOsHome,
} = {}) {
  throwIfStopped(signal);
  if (typeof sessionId !== 'string' || !OPENCODE_SESSION_ID_RE.test(sessionId)) {
    throw failure('Invalid OpenCode session ID.', 'invalid_argument');
  }
  if (typeof text !== 'string' || !text.trim() || !text.isWellFormed()) {
    throw failure('Message text must be valid non-empty Unicode.', 'invalid_argument');
  }
  const id = deterministicPromptId(messageId);

  if (opencode?.send) {
    beforeWrite(signal);
    const res = await opencode.send({
      sessionId,
      messageId,
      id,
      text,
      delivery: 'queue',
      resume: true,
      ...(metadata && typeof metadata === 'object' ? { metadata } : {}),
      signal,
    });
    const queueId = typeof res?.queue_id === 'string' && res.queue_id ? res.queue_id
      : typeof res?.id === 'string' && res.id ? res.id : id;
    return { status: 'queued', queue_id: queueId, acknowledged: true };
  }

  const service = await resolveLiveOpenCodeService({ env, signal, opencode, fetchImpl, fallbackToOsHome });
  const effectiveFetch = service.fetchImpl ?? globalThis.fetch;

  const payload = {
    id,
    text,
    delivery: 'queue',
    resume: true,
    ...(metadata && typeof metadata === 'object' ? { metadata } : {}),
  };

  // Pre-write gate: a pre-cancelled or out-of-budget call never dispatches the HTTP POST.
  beforeWrite(signal);

  let response;
  try {
    response = await fetchBounded(`${service.origin}/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      method: 'POST',
      headers: buildHeaders(service, { jsonBody: true }),
      body: JSON.stringify(payload),
      signal,
      timeoutMs: DEFAULT_WRITE_TIMEOUT_MS,
      fetchImpl: effectiveFetch,
    });
  } catch (error) {
    // Once POST /prompt is dispatched, any timeout, abort, or transport failure leaves delivery unconfirmed.
    throw failure(
      'OpenCode service did not confirm prompt delivery; the message may have already been queued.',
      'delivery_unconfirmed',
      { deliveryUnknown: true, ...(error?.name === 'AbortError' || signal?.aborted ? { name: 'AbortError' } : {}) },
    );
  }

  if (response.status >= 200 && response.status < 300) {
    let body;
    try {
      body = await readJsonResponse(response, MAX_SINGLE_RESPONSE_BYTES, signal);
    } catch {
      throw failure(
        'OpenCode accepted the prompt request, but its confirmation payload could not be read.',
        'delivery_unconfirmed',
        { deliveryUnknown: true },
      );
    }
    const queueId = typeof body?.data?.id === 'string' && body.data.id.trim() ? body.data.id.trim()
      : typeof body?.id === 'string' && body.id.trim() ? body.id.trim() : null;
    if (!queueId) {
      throw failure(
        'OpenCode accepted the prompt request without confirming a queued message ID.',
        'delivery_unconfirmed',
        { deliveryUnknown: true },
      );
    }
    return { status: 'queued', queue_id: queueId, acknowledged: true };
  }

  if (response.status === 404) {
    throw failure('The selected OpenCode session was not found.', 'target_unavailable');
  }
  if (response.status === 400) {
    throw failure('OpenCode rejected the prompt request as invalid.', 'invalid_argument');
  }
  if (response.status === 401 || response.status === 403) {
    throw failure('OpenCode service rejected authentication credentials.', 'route_unverified');
  }
  if (response.status === 409) {
    let rawText = '';
    let body = null;
    try {
      rawText = await readBoundedText(response, MAX_SINGLE_RESPONSE_BYTES, signal);
      body = rawText.trim() ? JSON.parse(rawText) : null;
    } catch { /* fall back to default conflict classification */ }
    throw classifyConflictError(body, rawText);
  }
  if (response.status >= 500) {
    throw failure(
      'OpenCode service returned a server error after receiving the prompt.',
      'delivery_unconfirmed',
      { deliveryUnknown: true },
    );
  }
  if (response.status >= 300 && response.status < 400) {
    throw failure('OpenCode service attempted an HTTP redirect, which is refused.', 'route_unverified');
  }
  throw failure('OpenCode rejected the prompt request.', 'request_rejected');
}
