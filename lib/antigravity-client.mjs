// Direct Connect HTTP+JSON client and agentapi CLI sender for Antigravity.
// CSRF tokens are only sent to validated loopback addresses and never written to disk.
import http from 'node:http';
import { execFile } from 'node:child_process';
import { beforeWrite, isCancelledError, remainingMs, stopError, throwIfStopped } from './call-time.mjs';
import { failure } from './outcome.mjs';
import { ownerId } from './store.mjs';
import { resolveAntigravityExecutable, validateAntigravityMessageArgs } from './antigravity-binary.mjs';

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CLI_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const LOOPBACK_RE = /^(localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/i;
const PRE_DELIVERY_CLI_ERROR = /\b(?:missing[_ ]env|not set|ANTIGRAVITY_LS_ADDRESS|ANTIGRAVITY_CSRF_TOKEN|invalid[_ ]argument|unknown flag|flag provided but not defined|usage:|required argument|requires at least|accepts \d+ arg|unauthenticated|permission[_ ]denied)\b/i;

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
  if (typeof conversationId !== 'string' || !conversationId.trim() || /[\r\n\0]/.test(conversationId) || conversationId.startsWith('-')) {
    throw failure('An explicit Antigravity conversation ID is required.', 'invalid_argument');
  }
  try {
    return ownerId(conversationId);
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

function sanitizeSingleLine(value, maxLength, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, maxLength);
}

function normalizeUpdatedAt(value) {
  if (typeof value === 'string') return sanitizeSingleLine(value, 64, '');
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function normalizeConversationRecord(raw, fallbackId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = raw.conversationId ?? raw.conversation_id ?? raw.id ?? fallbackId;
  if (typeof id !== 'string' || !id.trim()) return null;
  const titleSource = (typeof raw.annotations?.title === 'string' && raw.annotations.title.trim())
    ? raw.annotations.title
    : (typeof raw.state?.summary === 'string' && raw.state.summary.trim())
      ? raw.state.summary
      : (typeof raw.title === 'string' ? raw.title : '');
  const runState = raw.state?.runState ?? raw.runState ?? raw.state?.status ?? raw.status;
  const projectRaw = raw.projectId ?? raw.project_id ?? raw.annotations?.projectId ?? raw.state?.projectId;
  const updatedRaw = raw.updatedAt ?? raw.updateTime ?? raw.updated_at ?? raw.annotations?.updatedAt ?? raw.state?.updatedAt;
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
        if (statusCode === 404) {
          return finish(failure('The selected Antigravity conversation was not found.', 'target_unavailable'));
        }
        let text;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, totalBytes));
        } catch {
          return finish(failure('Antigravity Language Server returned invalid UTF-8.', 'protocol_incompatible'));
        }
        let parsed;
        try {
          parsed = text.trim() ? JSON.parse(text) : {};
        } catch {
          return finish(failure('Antigravity Language Server returned invalid JSON.', 'protocol_incompatible'));
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return finish(failure('Antigravity Language Server returned an unexpected response shape.', 'protocol_incompatible'));
        }
        if (parsed.code === 'not_found') {
          return finish(failure('The selected Antigravity conversation was not found.', 'target_unavailable'));
        }
        if (parsed.code === 'unauthenticated' || parsed.code === 'permission_denied') {
          return finish(failure('Antigravity Language Server denied access.', 'access_denied'));
        }
        if (statusCode < 200 || statusCode >= 300) {
          const reason = statusCode === 502 || statusCode === 503 || statusCode === 504
            ? 'route_unavailable'
            : parsed.code === 'invalid_argument' ? 'request_rejected' : 'request_rejected';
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
  if (skipped > 0) {
    warnings.push('Some Antigravity conversation records were malformed and omitted.');
  }
  return { conversations, warnings };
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
  const candidate = (parsed.conversation && typeof parsed.conversation === 'object' && !Array.isArray(parsed.conversation))
    ? parsed.conversation
    : parsed;
  const hasKnownShape = Boolean(
    parsed.conversation ||
    candidate.conversationId ||
    candidate.conversation_id ||
    candidate.id ||
    candidate.annotations ||
    candidate.state ||
    candidate.runState,
  );
  if (!hasKnownShape) {
    throw failure('The selected Antigravity conversation was not found.', 'target_unavailable');
  }
  const reportedId = candidate.conversationId ?? candidate.conversation_id ?? candidate.id;
  if (reportedId !== undefined && reportedId !== validId) {
    throw failure('Antigravity returned a conversation record that does not match the requested ID.', 'protocol_incompatible');
  }
  const normalized = normalizeConversationRecord(candidate, validId);
  if (!normalized || normalized.archived) {
    throw failure('The selected Antigravity conversation is unavailable or archived.', 'target_unavailable');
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
  const parsedAddr = validateLoopbackAddress(lsAddress);
  const token = validateCsrfToken(csrfToken);
  const validId = validateConversationId(conversationId);
  validateAntigravityMessageArgs(text, { platform: process.platform });

  const resolved = binary ?? resolveAntigravityExecutable({ env });
  if (!resolved || typeof resolved.command !== 'string' || !resolved.command || !Array.isArray(resolved.prefixArgs)) {
    throw failure('Antigravity executable (agy/agentapi) was not found.', 'route_unavailable', { deliveryUnknown: false });
  }

  const safeTitle = sanitizeSingleLine(title, 120, 'Bridge message');
  const childEnv = { ...env };
  childEnv.ANTIGRAVITY_LS_ADDRESS = parsedAddr.address;
  childEnv.ANTIGRAVITY_CSRF_TOKEN = token;
  delete childEnv.ANTIGRAVITY_CONVERSATION_ID;
  delete childEnv.ANTIGRAVITY_PROJECT_ID;

  beforeWrite(signal);

  const argv = [...resolved.prefixArgs, 'send-message', `--title=${safeTitle}`, validId, text];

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
            if (
              typeof error.code === 'string' &&
              ['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR'].includes(error.code) &&
              !error.killed &&
              !error.signal
            ) {
              return finish(failure('Antigravity executable could not be started.', 'route_unavailable', { deliveryUnknown: false }));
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
      if (typeof spawnError?.code === 'string' && ['ENOENT', 'EACCES', 'EPERM'].includes(spawnError.code)) {
        return finish(failure('Antigravity executable could not be started.', 'route_unavailable', { deliveryUnknown: false }));
      }
      return finish(failure('Antigravity send could not be started.', 'route_unavailable', { deliveryUnknown: false }));
    }
  });
}
