// Antigravity provider facade: Language Server / PSK host discovery, agentapi delivery, and diagnostics.
// Wraps Antigravity 3-surface host routing and CLI delivery behind the standard provider contract.

import fs from 'node:fs';
import path from 'node:path';
import { beforeWrite } from '../../call-time.mjs';
import { failure } from '../../outcome.mjs';
import { codexPeerContent, formatSenderLabel } from '../../peer-framing.mjs';
import { ownerId } from '../../store.mjs';
import { validateAntigravityMessageArgs } from './binary.mjs';
import { hasFreshAntigravityCaller } from './caller.mjs';
import { getAntigravityConversation, getAntigravityHosts, listAntigravityConversations, probeAntigravityHost, sendToAntigravity } from './host.mjs';

// Provider metadata
export const id = 'antigravity';
export const displayName = 'Antigravity';
export const direction = 'to_antigravity';
export const maxListLimit = 100;

// Identity & formatting helpers
export const ledgerId = who => `antigravity:${who.conversationId}`;
export const senderEndpoint = who => ({ kind: 'antigravity', id: who.conversationId });
export const senderLabel = who => formatSenderLabel('Antigravity conversation', who.conversationId);
export const clientName = () => 'antigravity';

export async function isRelevant(config, { who, application, signal } = {}) {
  if (who?.kind === 'antigravity' || application === 'antigravity' ||
      Boolean(config.env.ANTIGRAVITY_LS_ADDRESS) ||
      Boolean(config.env.ANTIGRAVITY_CONVERSATION_ID) ||
      config.env.MULTI_AGENT_BRIDGE_CLIENT === 'antigravity' ||
      Boolean(config.antigravity)) {
    return true;
  }
  const stateDir = path.resolve(config.stateDir);
  // Live (alive PID) or malformed antigravity-host.json (ignore dead-PID leftovers after uninstall).
  if (fs.existsSync(path.join(stateDir, 'antigravity-host.json'))) {
    try {
      const liveHosts = await getAntigravityHosts({ stateDir, signal });
      if (liveHosts.length > 0) return true;
    } catch {
      return true;
    }
  }
  // Fresh (or malformed/unreadable) antigravity-callers/ entries (ignore expired leftovers after uninstall).
  if (hasFreshAntigravityCaller({ stateDir, signal })) return true;
  // Staged Antigravity plugin in the configured profile home (only when HOME/USERPROFILE is present in config.env).
  const profileHome = config.env.USERPROFILE || config.env.HOME;
  if (typeof profileHome === 'string' && profileHome.trim()) {
    try {
      const pluginManifest = path.join(profileHome, '.gemini', 'config', 'plugins', 'multi-agent-bridge', 'plugin.json');
      const stat = fs.lstatSync(pluginManifest);
      if (stat.isFile() && !stat.isSymbolicLink()) return true;
    } catch { /* absent */ }
  }
  return false;
}

// Operations
export async function list(args, context, config) {
  const limit = args.limit ?? 20;
  const res = await listAntigravityConversations({
    stateDir: config.stateDir,
    env: config.env,
    limit,
    signal: context.signal,
    antigravity: config.antigravity,
  });
  const issues = Array.isArray(res.issues) ? res.issues : [];
  const conversations = (res.conversations ?? []).map(({ conversation_id, title = '', status = 'unknown', project_id = '', updated_at = '' }) => ({
    id: conversation_id,
    app: 'antigravity',
    title,
    status,
    cwd: '',
    project_id,
    updated_at,
  }));
  return { app: 'antigravity', conversations, warnings: res.warnings ?? [], ...(issues.length ? { issues } : {}) };
}

export function validateSend(args) {
  if (args.transport !== undefined) {
    throw failure('transport is only supported when app is "codex".', 'invalid_argument');
  }
  const rawId = args.target_id;
  const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
  if (typeof rawId !== 'string' || !trimmed || rawId !== trimmed || /[\r\n\0]/.test(rawId) || trimmed.startsWith('-')) {
    throw failure('An explicit Antigravity conversation ID is required.', 'invalid_argument');
  }
  let targetConversationId;
  try { targetConversationId = ownerId(trimmed); }
  catch { throw failure('Invalid Antigravity conversation ID.', 'invalid_argument'); }
  return { to: { kind: 'antigravity', id: targetConversationId }, draftExtra: {} };
}

export async function deliver({ route, messageId, message, who, config, signal, commit = fn => fn() }) {
  const remote = config.platform === 'darwin' && who.kind === 'codex';
  const replyHint = !remote && who.kind === 'codex' && who.transport === 'terminal' && config.platform === 'win32'
    ? 'Return transport to the sender’s Codex terminal not verified.'
    : '';
  const antigravityText = codexPeerContent({
    fromKind: who.kind,
    fromId: route.from.id,
    bridgeMessageId: messageId,
    body: message,
    remote,
    replyHint,
  });
  // Refuse overlong or NUL-containing bodies before recordMessage reserves the ID.
  validateAntigravityMessageArgs(antigravityText, { platform: config.platform });
  await getAntigravityConversation({
    stateDir: config.stateDir,
    env: config.env,
    conversationId: route.to.id,
    signal,
    antigravity: config.antigravity,
  });
  return commit(async () => {
    const target = await getAntigravityConversation({
      stateDir: config.stateDir,
      env: config.env,
      conversationId: route.to.id,
      signal,
      antigravity: config.antigravity,
    });
    beforeWrite(signal);
    const sent = await sendToAntigravity({
      stateDir: config.stateDir,
      env: config.env,
      conversationId: route.to.id,
      title: `Bridge message from ${who.kind}`,
      text: antigravityText,
      signal,
      antigravity: config.antigravity,
    });
    const targetStatus = sent?.targetStatus ?? target?.status ?? 'unknown';
    return {
      ...sent,
      status: targetStatus === 'running' ? 'queued' : 'submitted',
      target_status: targetStatus,
    };
  });
}

export async function doctor(context, config, state = {}) {
  const { who, signal = context.signal } = state;
  const checks = [];
  const add = (name, status, detail, reason) => checks.push({ name, status, detail, ...(status === 'pass' ? {} : { reason }) });
  const probe = await probeAntigravityHost({ stateDir: config.stateDir, env: config.env, signal, antigravity: config.antigravity });
  const agCaller = who?.kind === 'antigravity';
  const hostReason = probe.reason ?? 'route_unavailable';
  const hostStatus = probe.reachable ? 'pass'
    : hostReason === 'state_unavailable' ? 'fail'
    : hostReason === 'route_unverified' ? 'warning'
    : agCaller ? 'fail' : 'warning';
  add('antigravity_host', hostStatus, probe.reachable
    ? (probe.mode === 'direct'
      ? 'Antigravity Language Server is directly reachable.'
      : 'A registered Antigravity host accepts local connections and reaches the Language Server.')
    : probe.detail, hostReason);
  add('antigravity_binary', probe.binaryAvailable ? 'pass' : (agCaller ? 'fail' : 'warning'),
    probe.binaryAvailable
      ? 'The Antigravity CLI executable (agy/agentapi) is available.'
      : 'The Antigravity CLI executable (agy/agentapi) was not found.',
    'route_unavailable');
  let diagnosis;
  if (!probe.reachable) {
    diagnosis = {
      reason: hostReason,
      next_action: hostReason === 'state_unavailable'
        ? 'Check the shared state directory and its saved Antigravity host records.'
        : 'Start the Antigravity bridge host so Claude Code and Codex can list and message Antigravity conversations: in Antigravity App, enable "sidecars": { "multi-agent-bridge-host": { "enabled": true } } in ~/.gemini/config/config.json and restart; in Antigravity IDE, App, or CLI, start node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs as a background daemon from an Antigravity chat shell (outbound sends from Antigravity to Claude Code and Codex still work via hooks without a host).',
    };
  } else if (!probe.binaryAvailable) {
    diagnosis = {
      reason: 'route_unavailable',
      next_action: 'Install the Antigravity CLI (agy/agentapi) or set MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN.',
    };
  }
  return { checks, reachable: Boolean(probe.reachable), binaryAvailable: Boolean(probe.binaryAvailable), diagnosis };
}

// Standardized provider export
export const antigravityProvider = Object.freeze({
  id,
  displayName,
  direction,
  maxListLimit,
  ledgerId,
  senderEndpoint,
  senderLabel,
  clientName,
  isRelevant,
  list,
  validateSend,
  deliver,
  doctor,
});

export default antigravityProvider;
