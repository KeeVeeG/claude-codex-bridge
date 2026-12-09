// Fail-closed per-call OpenCode caller verification via _meta['ai.opencode/sessionID'].
import { throwIfStopped } from '../../call-time.mjs';
import { failure } from '../../outcome.mjs';
import { getOpenCodeSession, OPENCODE_SESSION_ID_RE } from './client.mjs';
import { discoverOpenCodeRegistrations } from './service.mjs';

export const OPENCODE_META_KEY = 'ai.opencode/sessionID';
export const STANDALONE_REPLY_HINT = 'Return transport to the sender’s standalone OpenCode session is not verified.';

function callerError(message, reason = 'caller_invalid') {
  return failure(message, reason, { application: 'opencode' });
}

export function validateOpenCodeSessionId(id, { reason = 'invalid_argument' } = {}) {
  if (typeof id !== 'string' || !OPENCODE_SESSION_ID_RE.test(id)) {
    throw failure(
      'An exact OpenCode session ID (ses_...) is required.',
      reason,
      reason === 'caller_invalid' ? { application: 'opencode' } : {},
    );
  }
  return id;
}

/**
 * Returns true when _meta['ai.opencode/sessionID'] is present and valid.
 * Throws caller_invalid if the key is present with a non-string or malformed value.
 */
export function hasOpenCodeCallerMetadata(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  if (!Object.hasOwn(meta, OPENCODE_META_KEY)) return false;
  const raw = meta[OPENCODE_META_KEY];
  if (typeof raw !== 'string' || !OPENCODE_SESSION_ID_RE.test(raw)) {
    throw callerError('Invalid OpenCode session identity in MCP metadata.');
  }
  return true;
}

function hasDiscoverableService({ env, opencode, fallbackToOsHome }) {
  if (opencode?.get || opencode?.url || opencode?.serviceFile || opencode?.stateDir) return true;
  const discovered = discoverOpenCodeRegistrations({ env, opencode, fallbackToOsHome });
  return discovered.configured || discovered.registrations.length > 0;
}

/**
 * Resolve and verify the calling OpenCode conversation from per-call MCP metadata.
 * - Requires trusted OpenCode context (opencodeClient === true || env.MULTI_AGENT_BRIDGE_CLIENT === 'opencode').
 * - Fails closed if _meta['ai.opencode/sessionID'] is missing or malformed.
 * - Verifies existence, rejects subagent sessions (parentID -> access_denied), and rejects archived sessions
 *   whenever a local OpenCode v2 service is reachable or configured.
 * - Allows verified outbound calls in standalone mode (opencode --standalone) with an explicit replyHint.
 */
export async function resolveOpenCodeCaller({
  metadata = {},
  env = process.env,
  signal,
  opencode,
  opencodeClient = false,
  verify = true,
  fallbackToOsHome,
} = {}) {
  throwIfStopped(signal);
  const trustedClient = opencodeClient === true || env?.MULTI_AGENT_BRIDGE_CLIENT === 'opencode';
  const hasMeta = hasOpenCodeCallerMetadata(metadata);

  if (!trustedClient && !hasMeta) {
    throw callerError('Could not identify the calling OpenCode session.');
  }
  if (!trustedClient) {
    throw callerError('OpenCode caller metadata is only accepted from an OpenCode client.');
  }
  if (!hasMeta) {
    throw callerError('The calling OpenCode session identity is unavailable in this tool call.');
  }

  const sessionId = validateOpenCodeSessionId(metadata[OPENCODE_META_KEY], { reason: 'caller_invalid' });
  const effectiveFallback = fallbackToOsHome ?? (env === process.env);

  if (hasDiscoverableService({ env, opencode, fallbackToOsHome: effectiveFallback })) {
    try {
      const info = await getOpenCodeSession({
        sessionId,
        env,
        signal,
        opencode,
        fallbackToOsHome: effectiveFallback,
      });
      if (info.isChild) {
        throw callerError('Only main OpenCode conversations may use bridge tools; subagent calls are refused.', 'access_denied');
      }
      if (info.isArchived) {
        throw callerError('The calling OpenCode session is archived.');
      }
      return { kind: 'opencode', sessionId, standalone: false };
    } catch (error) {
      throwIfStopped(signal);
      if (error.reason === 'access_denied' || error.reason === 'caller_invalid') {
        throw error;
      }
      if (error.reason === 'target_unavailable') {
        throw callerError('The calling OpenCode session does not exist.');
      }
      if (error.reason === 'route_unavailable') {
        return {
          kind: 'opencode',
          sessionId,
          standalone: true,
          replyHint: STANDALONE_REPLY_HINT,
        };
      }
      if (verify) {
        if (error.reason === 'route_unverified') {
          throw callerError('Could not verify the calling OpenCode session with the local service.', 'caller_unverified');
        }
        throw callerError(error.message || 'Could not verify the calling OpenCode session.', error.reason ?? 'caller_invalid');
      }
      return {
        kind: 'opencode',
        sessionId,
        standalone: true,
        replyHint: STANDALONE_REPLY_HINT,
      };
    }
  }

  return {
    kind: 'opencode',
    sessionId,
    standalone: true,
    replyHint: STANDALONE_REPLY_HINT,
  };
}
