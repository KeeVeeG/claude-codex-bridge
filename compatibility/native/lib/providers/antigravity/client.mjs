// Direct Connect HTTP+JSON client and agentapi CLI sender for Antigravity.
// CSRF tokens are only sent to validated loopback addresses and never written to disk.
import http from 'node:http';
import { execFile } from 'node:child_process';
import { beforeWrite, isCancelledError, remainingMs, stopError, throwIfStopped } from '../../call-time.mjs';
import { hasUnsafeNodeDebug, UNSAFE_NODE_DEBUG_ADVICE } from '../../node-debug.mjs';
import { failure } from '../../outcome.mjs';
import { sanitizeSingleLine } from '../../peer-framing.mjs';
import { ownerId } from '../../store.mjs';
import { resolveAntigravityExecutable, validateAntigravityMessageArgs } from './binary.mjs';

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CLI_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const LOOPBACK_RE = /^(localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/i;
const PRE_DELIVERY_CLI_ERROR = /(?:\b(?:missing[_ ]env|not set|ANTIGRAVITY_LS_ADDRESS|ANTIGRAVITY_CSRF_TOKEN|invalid[_ ]argument|unknown flag|flag provided but not defined|required argument|requires at least|accepts \d+ arg|unauthenticated|permission[_ ]denied)\b|\busage:)/i;
const PRE_SPAWN_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'ENOEXEC', 'ENAMETOOLONG', 'E2BIG']);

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
  return {
    conversation_id: id,
    title: sanitizeSingleLine(titleSource, 200, ''),
    status: normalizeAntigravityStatus(runState),
    archived,
    project_id: typeof projectRaw === 'string' ? sanitizeSingleLine(projectRaw, 200, '') : '',
    updated_at: normalizeUpdatedAt(updatedRaw),
  };
}

function connectRpc({ lsAddress, csrfToken, method, payload, signal, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS }) {
  throwIfStopped(signal);
  if (hasUnsafeNodeDebug()) {
    throw failure(`Node debug tracing can expose Antigravity credentials and message text. ${UNSAFE_NODE_DEBUG_ADVICE}`, 'access_denied', { deliveryUnknown: false });
  }
  const { host, port } = validateLoopbackAddress(lsAddress);
  const token = validateCsrfToken(csrfToken);
  const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
  const waitMs = Math.max(1, Math.min(timeoutMs, remainingMs(signal)));

  return new Promise((resolve, reject) => {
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
      res.on('data', chunk => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          finish(failure('Antigravity Language Server response exceeded the size limit.', 'protocol_incompatible'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', () => {
        finish(failure('Antigravity Language Server connection failed while reading the response.', 'route_unavailable'));
      });
      res.on('end', () => {
        if (settled) return;
        const statusCode = res.statusCode ?? 0;
        if (statusCode === 401 || statusCode === 403) {
          return finish(failure('Antigravity Language Server denied access.', 'access_denied'));
        }
        let text;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, totalBytes));
        } catch {
          return finish(failure('Antigravity Language Server returned invalid UTF-8.', 'protocol_incompatible'));
        }
        let parsed;
        try {
          if (!text.trim()) {
            if (statusCode === 404) {
              return finish(failure('Antigravity Language Server returned an empty HTTP 404 response.', 'protocol_incompatible'));
            }
            parsed = {};
          } else {
            parsed = JSON.parse(text);
          }
        } catch {
          return finish(failure('Antigravity Language Server returned invalid JSON.', 'protocol_incompatible'));
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return finish(failure('Antigravity Language Server returned an unexpected response shape.', 'protocol_incompatible'));
        }
        if (parsed.code === 'unimplemented') {
          return finish(failure('Antigravity Language Server does not implement the required ConversationService method.', 'protocol_incompatible'));
        }
        if (parsed.code === 'not_found') {
          return finish(failure('The selected Antigravity conversation was not found.', 'target_unavailable', { notFound: true }));
        }
        if (parsed.code === 'unauthenticated' || parsed.code === 'permission_denied') {
          return finish(failure('Antigravity Language Server denied access.', 'access_denied'));
        }
        if (statusCode === 404) {
          if (method === 'GetConversation') {
            return finish(failure('The selected Antigravity conversation was not found.', 'target_unavailable', { notFound: true }));
          }
          return finish(failure(`Antigravity Language Server does not support ${method} (HTTP 404).`, 'protocol_incompatible'));
        }
        if (statusCode < 200 || statusCode >= 300) {
          const reason = statusCode === 502 || statusCode === 503 || statusCode === 504
            ? 'route_unavailable'
            : 'request_rejected';
          return finish(failure(`Antigravity Language Server rejected the request (HTTP ${statusCode}).`, reason));
        }
        finish(null, parsed);
      });
    });

    const onAbort = () => finish(stopError(signal));
    const timer = setTimeout(() => {
      finish(signal?.aborted ? stopError(signal) : failure('Antigravity Language Server did not answer in time.', 'route_unverified'));
    }, waitMs);
    timer.unref?.();

    req.on('error', () => {
      if (signal?.aborted) return finish(stopError(signal));
      finish(failure('Antigravity Language Server is not reachable.', 'route_unavailable'));
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    req.end(body);
  });
}

export async function listAntigravityConversationsDirect({ lsAddress, csrfToken, limit = 20, signal, timeoutMs } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw failure('limit must be an integer from 1 to 100.', 'invalid_argument');
  }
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
  for (const item of rawList) {
    const normalized = normalizeConversationRecord(item);
    if (!normalized) {
      skipped++;
      continue;
    }
    if (normalized.archived) continue;
    const { archived, ...visible } = normalized;
    conversations.push(visible);
    if (conversations.length >= limit) break;
  }
  const issues = [];
  if (skipped > 0) {
    warnings.push('Some Antigravity conversation records were malformed and omitted.');
    issues.push({ source: 'antigravity', reason: 'protocol_incompatible' });
  }
  return { conversations, warnings, ...(issues.length ? { issues } : {}) };
}

export async function getAntigravityConversationDirect({ lsAddress, csrfToken, conversationId, signal, timeoutMs } = {}) {
  const validId = validateConversationId(conversationId);
  const parsed = await connectRpc({
    lsAddress,
    csrfToken,
    method: 'GetConversation',
    payload: { conversationId: validId },
    signal,
    timeoutMs,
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
  if (normalized.archived) {
    throw failure('The selected Antigravity conversation is archived.', 'target_unavailable', { archived: true });
  }
  return { ...normalized, archived: false };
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
  if (!resolved || typeof resolved.command !== 'string' || !resolved.command || !Array.isArray(resolved.prefixArgs)) {
    throw failure('Antigravity executable (agy/agentapi) was not found.', 'route_unavailable', { deliveryUnknown: false });
  }

  const safeTitle = sanitizeSingleLine(title, 120, 'Bridge message');
  const argv = [...resolved.prefixArgs, 'send-message', `--title=${safeTitle}`, validId, text];
  validateAntigravityMessageArgs(text, { platform: process.platform, command: resolved.command, args: argv });

  const childEnv = { ...env };
  childEnv.ANTIGRAVITY_LS_ADDRESS = parsedAddr.address;
  childEnv.ANTIGRAVITY_CSRF_TOKEN = token;
  delete childEnv.ANTIGRAVITY_CONVERSATION_ID;
  delete childEnv.ANTIGRAVITY_PROJECT_ID;

  beforeWrite(signal);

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
              return finish(preSpawn);
            }
            if (signal?.aborted || isCancelledError(error) || error.killed || error.signal) {
              const deadline = signal?.reason?.code === 'BRIDGE_DEADLINE' || error.code === 'BRIDGE_DEADLINE';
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
              if (typeof parsedErr?.error === 'string') detail = parsedErr.error;
              else if (typeof parsedErr?.error?.message === 'string') detail = parsedErr.error.message;
              else if (typeof parsedErr?.message === 'string') detail = parsedErr.message;
            } catch { /* ignore non-JSON stdout */ }
            const combined = `${detail}\n${String(stderr || '')}`;
            if (PRE_DELIVERY_CLI_ERROR.test(combined)) {
              return finish(failure('Antigravity rejected the send request before delivery.', 'request_rejected', { deliveryUnknown: false }));
            }
            return finish(failure('Antigravity send exited without confirming delivery.', 'delivery_unconfirmed', { deliveryUnknown: true }));
          }

          let parsed;
          try {
            parsed = JSON.parse(String(stdout || '').trim());
          } catch {
            return finish(failure('Antigravity did not return a valid delivery confirmation.', 'delivery_unconfirmed', { deliveryUnknown: true }));
          }
          if (parsed?.response?.sendMessage?.recipientId !== validId) {
            return finish(failure('Antigravity did not confirm the intended recipient for the message.', 'delivery_unconfirmed', { deliveryUnknown: true }));
          }
          finish(null, { status: 'submitted', method: 'agentapi', recipientId: validId });
        },
      );
    } catch (spawnError) {
      return finish(classifySpawnError(spawnError) ?? failure('Antigravity send could not be started.', 'route_unavailable', { deliveryUnknown: false }));
    }
  });
}
