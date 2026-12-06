// Per-call metadata, hook correlation store, and caller resolution for Antigravity.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { throwIfStopped } from './call-time.mjs';
import { failure } from './outcome.mjs';
import { ensureStateDirectory } from './state-directory.mjs';
import { readBoundedJson, replaceTextSync } from './state-files.mjs';
import { withStateLock } from './state-lock.mjs';
import { defaultStateDir, ownerId } from './store.mjs';
import { getAntigravityConversation, getAntigravityHosts } from './antigravity-host.mjs';

const CALLERS_FILE = 'antigravity-callers.json';
const MAX_CALLER_ENTRIES = 64;
const CALLER_TTL_MS = 60_000;
const MAX_CALLERS_BYTES = 65_536;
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
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) {
    throw callerInvalid(errorMessage);
  }
  try {
    return ownerId(value.trim());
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
    if (typeof item.conversationId !== 'string' || !item.conversationId.trim()) continue;
    if (!Number.isSafeInteger(item.recordedAt) || item.recordedAt <= 0) continue;
    entries.push({
      conversationId: item.conversationId,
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

function readCallerEntries(stateDir) {
  const { directory, file } = callersPath(stateDir);
  try {
    checkDirectory(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  try {
    return readBoundedJson(file, MAX_CALLERS_BYTES, {
      validate: validateCallerEntries,
      invalid: () => failure('Antigravity caller correlation store is malformed or unreadable.', 'state_unavailable'),
    });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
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
      if (entry.toolCallId && item.toolCallId === entry.toolCallId) return false;
      if (!entry.toolCallId && item.conversationId === entry.conversationId && item.event === entry.event &&
          item.toolName === entry.toolName && item.argsHash === entry.argsHash) {
        return false;
      }
      return true;
    });
    const next = [entry, ...fresh].slice(0, MAX_CALLER_ENTRIES);
    replaceTextSync(file, `${JSON.stringify({ schemaVersion: 1, entries: next }, null, 2)}\n`);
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
  const entries = readCallerEntries(stateDir).filter(entry => isFresh(entry, now));
  if (entries.length === 0) return null;

  // 1. Exact toolCallId match
  if (typeof toolCallId === 'string' && toolCallId.trim()) {
    const id = toolCallId.trim();
    const matches = entries.filter(entry => entry.toolCallId === id);
    const distinct = [...new Set(matches.map(entry => entry.conversationId))];
    if (distinct.length === 1) return { conversationId: distinct[0], match: 'toolCallId' };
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
    if (distinct.length === 1) return { conversationId: distinct[0], match: 'toolArgs' };
    if (distinct.length > 1) {
      throw failure('Multiple Antigravity conversations matched the same tool call arguments; caller is ambiguous.', 'caller_unverified', { application: 'antigravity' });
    }
  }

  // 3. Unique active PreInvocation / SessionStart conversation within TTL
  const sessionMatches = entries.filter(entry => entry.event === 'PreInvocation' || entry.event === 'SessionStart');
  const distinctSessions = [...new Set(sessionMatches.map(entry => entry.conversationId))];
  if (distinctSessions.length === 1) return { conversationId: distinctSessions[0], match: 'session' };
  if (distinctSessions.length > 1) {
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
  if (!conversationId && (env.CLAUDE_CODEX_BRIDGE_CLIENT === 'antigravity' || Boolean(env.ANTIGRAVITY_LS_ADDRESS))) {
    const toolCallId = metaToolCallId(metadata);
    const argsHash = toolName && args && typeof args === 'object' ? hashAntigravityArgs(args) : undefined;
    const matched = lookupAntigravityCaller({ stateDir, toolCallId, toolName, argsHash, now, signal });
    if (matched) {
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
        if (error.reason === 'target_unavailable') {
          throw callerInvalid('The calling Antigravity conversation does not exist or is archived.');
        }
        // If LS/host is unreachable, do not block outbound calls to Claude/Codex on verified metadata/hook ID.
      }
    }
  }

  return { kind: 'antigravity', conversationId, source };
}
