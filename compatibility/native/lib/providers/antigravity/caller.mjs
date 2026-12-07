// Per-call metadata, hook correlation store, and caller resolution for Antigravity.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { throwIfStopped } from '../../call-time.mjs';
import { failure } from '../../outcome.mjs';
import { ensureStateDirectory } from '../../state-directory.mjs';
import { readBoundedJson, replaceTextSync, waitForSharingRetry } from '../../state-files.mjs';
import { withStateLock } from '../../state-lock.mjs';
import { defaultStateDir, ownerId } from '../../store.mjs';
import { getAntigravityConversation, getAntigravityHosts } from './host.mjs';

const CALLERS_FILE = 'antigravity-callers.json';
const MAX_CALLER_ENTRIES = 64;
const CALLER_TTL_MS = 60_000;
const MAX_CALLERS_BYTES = 65_536;
const MAX_CONVERSATION_ID_BYTES = 500; // Leaves room for `'antigravity:'` prefix within ownerId's 512-byte cap.
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function retryChanged(until) {
  const remaining = until - performance.now();
  if (remaining <= 0) return false;
  Atomics.wait(sleepBuffer, 0, 0, Math.min(10, remaining));
  return true;
}
const META_KEYS = [
  'x-antigravity-turn-metadata',
  'com.google.antigravity/conversationId',
  'antigravity/conversationId',
  'antigravity/conversation_id',
  'conversationId',
  'conversation_id',
];

function callerInvalid(message) {
  return failure(message, 'caller_invalid', { application: 'antigravity' });
}

function validateConversationOwner(value, errorMessage = 'Invalid Antigravity conversation identity.') {
  if (typeof value !== 'string') {
    throw callerInvalid(errorMessage);
  }
  const trimmed = value.trim();
  if (!trimmed || /[\r\n\0]/.test(value) || trimmed.startsWith('-') || Buffer.byteLength(trimmed, 'utf8') > MAX_CONVERSATION_ID_BYTES) {
    throw callerInvalid(errorMessage);
  }
  try {
    return ownerId(trimmed);
  } catch {
    throw callerInvalid(errorMessage);
  }
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function hashAntigravityArgs(args) {
  return crypto.createHash('sha256').update(canonicalJson(args ?? {})).digest('hex');
}

function extractMetaCandidates(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return { present: false, candidates: [] };
  const present = META_KEYS.some(key => Object.hasOwn(metadata, key));
  if (!present) return { present: false, candidates: [] };

  let turn = metadata['x-antigravity-turn-metadata'];
  if (typeof turn === 'string') {
    try {
      turn = JSON.parse(turn);
    } catch {
      throw callerInvalid('Invalid Antigravity turn metadata.');
    }
  }
  if (turn !== undefined && (turn === null || typeof turn !== 'object' || Array.isArray(turn))) {
    throw callerInvalid('Invalid Antigravity turn metadata.');
  }

  const rawCandidates = [
    turn?.conversation_id,
    turn?.conversationId,
    metadata['com.google.antigravity/conversationId'],
    metadata['antigravity/conversationId'],
    metadata['antigravity/conversation_id'],
    metadata.conversationId,
    metadata.conversation_id,
  ].filter(value => value !== undefined);

  if (rawCandidates.some(value => typeof value !== 'string' || !value.trim())) {
    throw callerInvalid('Invalid Antigravity conversation identity in MCP metadata.');
  }

  const normalized = rawCandidates.map(value =>
    validateConversationOwner(value, 'Invalid Antigravity conversation identity in MCP metadata.'),
  );
  const identities = [...new Set(normalized)];
  if (identities.length > 1) {
    throw callerInvalid('Conflicting Antigravity conversation identities in MCP metadata.');
  }
  return { present: true, candidates: identities };
}

export function antigravityConversationId(metadata = {}) {
  const { candidates } = extractMetaCandidates(metadata);
  const conversationId = candidates[0];
  if (!conversationId) {
    throw callerInvalid('The calling Antigravity conversation identity is unavailable in this tool call.');
  }
  return conversationId;
}

export function hasAntigravityCallerMetadata(metadata) {
  const { present } = extractMetaCandidates(metadata);
  return present;
}

function callersPath(stateDir) {
  const directory = path.resolve(stateDir || defaultStateDir());
  return { directory, file: path.join(directory, CALLERS_FILE) };
}

function checkDirectory(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw failure('Antigravity caller store must use a real local state directory.', 'state_unavailable');
  }
}

function validateCallerEntries(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1 || !Array.isArray(value.entries)) {
    throw failure('Invalid Antigravity caller correlation store format.', 'state_unavailable');
  }
  const entries = [];
  for (const item of value.entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    let validId;
    try {
      validId = validateConversationOwner(item.conversationId);
    } catch {
      continue;
    }
    if (!Number.isSafeInteger(item.recordedAt) || item.recordedAt <= 0) continue;
    entries.push({
      conversationId: validId,
      ...(typeof item.toolCallId === 'string' && item.toolCallId ? { toolCallId: item.toolCallId } : {}),
      ...(typeof item.toolName === 'string' && item.toolName ? { toolName: item.toolName } : {}),
      ...(typeof item.argsHash === 'string' && item.argsHash ? { argsHash: item.argsHash } : {}),
      ...(typeof item.cwd === 'string' && item.cwd ? { cwd: item.cwd } : {}),
      event: typeof item.event === 'string' && item.event ? item.event : 'PreInvocation',
      recordedAt: item.recordedAt,
    });
  }
  return entries;
}

function readCallerEntries(stateDir, signal) {
  throwIfStopped(signal);
  const { directory, file } = callersPath(stateDir);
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
    validate: validateCallerEntries,
    invalid(phase) {
      if (phase === 'open' || phase === 'read') {
        const changedError = new Error('Antigravity caller correlation store changed while reading.');
        changedError.code = 'CALLERS_CHANGED';
        return changedError;
      }
      return failure('Antigravity caller correlation store is malformed or unreadable.', 'state_unavailable');
    },
  };
  for (;;) {
    throwIfStopped(signal);
    try {
      return readBoundedJson(file, MAX_CALLERS_BYTES, checks);
    } catch (error) {
      const changed = error.code === 'CALLERS_CHANGED' || (error.code === 'ENOENT' && observedFile);
      if ((changed && retryChanged(until)) || waitForSharingRetry(error, until)) continue;
      if (error.code === 'ENOENT') return [];
      if (error.code === 'CALLERS_CHANGED') {
        throw failure('Antigravity caller correlation store changed while reading. Retry the same call.', 'caller_unverified', { application: 'antigravity' });
      }
      throw error;
    }
  }
}

function isFresh(entry, now) {
  const age = now - entry.recordedAt;
  return age >= -60_000 && age <= CALLER_TTL_MS;
}

function matchesToolName(recordedName, requestedName) {
  if (!recordedName || !requestedName) return false;
  return recordedName === requestedName ||
    recordedName.endsWith(`_${requestedName}`) ||
    recordedName.endsWith(`__${requestedName}`) ||
    recordedName.endsWith(`:${requestedName}`);
}

function serializeCallers(entries) {
  const bounded = entries.slice(0, MAX_CALLER_ENTRIES);
  for (;;) {
    const serialized = `${JSON.stringify({ schemaVersion: 1, entries: bounded })}\n`;
    if (Buffer.byteLength(serialized, 'utf8') <= MAX_CALLERS_BYTES) return serialized;
    if (bounded.length <= 1) {
      throw failure('Antigravity caller correlation store exceeds its size limit.', 'state_unavailable');
    }
    bounded.pop();
  }
}

export function recordAntigravityCaller({
  stateDir,
  conversationId,
  toolCallId,
  toolName,
  argsHash,
  cwd,
  event = 'PreInvocation',
  now = Date.now(),
} = {}) {
  const validId = validateConversationOwner(conversationId);
  const { directory, file } = callersPath(stateDir);
  ensureStateDirectory(directory);
  checkDirectory(directory);

  const entry = {
    conversationId: validId,
    ...(typeof toolCallId === 'string' && toolCallId.trim() ? { toolCallId: toolCallId.trim().slice(0, 256) } : {}),
    ...(typeof toolName === 'string' && toolName.trim() ? { toolName: toolName.trim().slice(0, 128) } : {}),
    ...(typeof argsHash === 'string' && /^[a-f0-9]{64}$/.test(argsHash) ? { argsHash } : {}),
    ...(typeof cwd === 'string' && cwd.trim() ? { cwd: cwd.trim().slice(0, 1024) } : {}),
    event: typeof event === 'string' && event.trim() ? event.trim().slice(0, 64) : 'PreInvocation',
    recordedAt: Number.isSafeInteger(now) ? now : Date.now(),
  };

  return withStateLock(directory, () => {
    let existing = [];
    try {
      existing = readCallerEntries(directory);
    } catch {
      existing = [];
    }
    const fresh = existing.filter(item => {
      if (!isFresh(item, entry.recordedAt)) return false;
      if (entry.toolCallId && item.toolCallId === entry.toolCallId && item.conversationId === entry.conversationId) return false;
      if (!entry.toolCallId && item.conversationId === entry.conversationId && item.event === entry.event &&
          item.toolName === entry.toolName && item.argsHash === entry.argsHash) {
        return false;
      }
      return true;
    }).sort((left, right) => right.recordedAt - left.recordedAt);
    const next = [entry, ...fresh].slice(0, MAX_CALLER_ENTRIES);
    replaceTextSync(file, serializeCallers(next));
    return entry;
  });
}

export function lookupAntigravityCaller({
  stateDir,
  toolCallId,
  toolName,
  argsHash,
  now = Date.now(),
  signal,
} = {}) {
  throwIfStopped(signal);
  const entries = readCallerEntries(stateDir, signal).filter(entry => isFresh(entry, now));
  if (entries.length === 0) return null;

  // 1. Exact toolCallId match
  if (typeof toolCallId === 'string' && toolCallId.trim()) {
    const id = toolCallId.trim();
    const matches = entries.filter(entry => entry.toolCallId === id);
    const distinct = [...new Set(matches.map(entry => entry.conversationId))];
    if (distinct.length === 1) return { conversationId: validateConversationOwner(distinct[0]), match: 'toolCallId' };
    if (distinct.length > 1) {
      throw failure('Conflicting Antigravity conversations matched this tool call ID.', 'caller_unverified', { application: 'antigravity' });
    }
  }

  // 2. Fresh PreToolUse match on (toolName, argsHash)
  if (typeof toolName === 'string' && toolName.trim() && typeof argsHash === 'string' && argsHash) {
    const matches = entries.filter(entry =>
      entry.event === 'PreToolUse' && matchesToolName(entry.toolName, toolName) && entry.argsHash === argsHash,
    );
    const distinct = [...new Set(matches.map(entry => entry.conversationId))];
    if (distinct.length === 1) return { conversationId: validateConversationOwner(distinct[0]), match: 'toolArgs' };
    if (distinct.length > 1) {
      throw failure('Multiple Antigravity conversations matched the same tool call arguments; caller is ambiguous.', 'caller_unverified', { application: 'antigravity' });
    }
  }

  // 3. Unique active conversation across all fresh entries within TTL
  const distinctActive = [...new Set(entries.map(entry => entry.conversationId))];
  if (distinctActive.length === 1) return { conversationId: validateConversationOwner(distinctActive[0]), match: 'session' };
  if (distinctActive.length > 1) {
    throw failure(
      'Multiple Antigravity conversations are active simultaneously; caller identity cannot be uniquely verified.',
      'caller_unverified',
      { application: 'antigravity' },
    );
  }
  return null;
}

function metaToolCallId(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const candidate = metadata['antigravity/toolCallId'] ??
    metadata['com.google.antigravity/toolCallId'] ??
    metadata.toolCallId ??
    metadata.toolUseId;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
}

export async function resolveAntigravityCaller({
  metadata = {},
  env = process.env,
  stateDir,
  toolName,
  args,
  signal,
  antigravity,
  antigravityClient = false,
  verify = false,
  now = Date.now(),
} = {}) {
  throwIfStopped(signal);
  let conversationId = null;
  let source = null;

  // Priority 1: Per-call MCP _meta
  if (hasAntigravityCallerMetadata(metadata)) {
    conversationId = antigravityConversationId(metadata);
    source = 'meta';
  }

  // Priority 2: Hook correlation store (only when explicitly configured as Antigravity client or LS env present)
  const allowHookStore = Boolean(antigravityClient || env.MULTI_AGENT_BRIDGE_CLIENT === 'antigravity' || env.ANTIGRAVITY_LS_ADDRESS);
  if (!conversationId && allowHookStore) {
    const toolCallId = metaToolCallId(metadata);
    const argsHash = toolName && args && typeof args === 'object' ? hashAntigravityArgs(args) : undefined;
    const matched = lookupAntigravityCaller({ stateDir, toolCallId, toolName, argsHash, now, signal });
    if (matched) {
      if (matched.match === 'session' && env.ANTIGRAVITY_CONVERSATION_ID) {
        const envId = validateConversationOwner(
          env.ANTIGRAVITY_CONVERSATION_ID,
          'Invalid ANTIGRAVITY_CONVERSATION_ID environment variable.',
        );
        if (envId !== matched.conversationId) {
          throw failure(
            'The active Antigravity session hook conflicts with ANTIGRAVITY_CONVERSATION_ID; caller identity cannot be uniquely verified.',
            'caller_unverified',
            { application: 'antigravity' },
          );
        }
      }
      conversationId = matched.conversationId;
      source = 'hook';
    }
  }

  // Priority 3: Explicit env.ANTIGRAVITY_CONVERSATION_ID
  if (!conversationId && env.ANTIGRAVITY_CONVERSATION_ID) {
    conversationId = validateConversationOwner(
      env.ANTIGRAVITY_CONVERSATION_ID,
      'Invalid ANTIGRAVITY_CONVERSATION_ID environment variable.',
    );
    source = 'env';
  }

  if (!conversationId) {
    throw callerInvalid('Could not identify the calling Antigravity conversation. Configure Antigravity caller hooks or per-call metadata.');
  }

  // Optional live verification against LS/host when reachable.
  if (verify) {
    const hasEndpoint = Boolean(antigravity?.get) ||
      Boolean(env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN) ||
      (await getAntigravityHosts({ stateDir, signal }).catch(() => [])).length > 0;
    if (hasEndpoint) {
      try {
        await getAntigravityConversation({ stateDir, env, conversationId, signal, antigravity });
      } catch (error) {
        throwIfStopped(signal);
        if (error.reason === 'route_unavailable' || error.reason === 'route_unverified') {
          // If LS/host is unreachable or timed out, do not block outbound calls on verified metadata/hook ID.
        } else if (error.reason === 'target_unavailable') {
          throw callerInvalid('The calling Antigravity conversation does not exist or is archived.');
        } else {
          throw callerInvalid(error.message || 'The calling Antigravity conversation could not be verified.');
        }
      }
    }
  }

  return { kind: 'antigravity', conversationId, source };
}
