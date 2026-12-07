// Claude Code provider facade: local session discovery, inbox delivery, and diagnostics.
// Wraps native Claude sockets and mod-receiver transports behind the standard provider contract.

import { failure } from '../../outcome.mjs';
import { collaboratorNotice, formatSenderLabel, quoted } from '../../peer-framing.mjs';
import { resolveClaudeSession, sendToClaude, verifiedClaudeSessions } from './sessions.mjs';

// Provider metadata
export const id = 'claude';
export const displayName = 'Claude Code';
export const direction = 'to_claude';
export const maxListLimit = 100;

const DOCTOR_INBOX_MS = 4500;

// Identity & formatting helpers
export const ledgerId = who => `claude:${who.endpoint.sessionId}`;
export const senderEndpoint = who => ({ kind: 'claude', id: who.endpoint.sessionId });
export const senderLabel = who => formatSenderLabel('Claude session', who.endpoint.sessionId);
export const clientName = who => who.endpoint.entrypoint;

function doctorFact(detail) {
  const end = detail?.indexOf('. ');
  return end >= 0 ? detail.slice(0, end + 1) : detail;
}

// Operations
export async function list(args, context, config) {
  const result = await verifiedClaudeSessions({
    registryDir: config.registryDir,
    signal: context.signal,
    probe: context.processProbe,
  });
  // Rows are verified inboxes only. A registration replaced by a restart is routine, not incompleteness.
  const issues = result.issues.filter(item => item.reason !== 'target_changed');
  const mapped = result.sessions.map(({ sessionId, name: title, cwd, entrypoint, status }) => ({
    id: sessionId,
    app: 'claude',
    title,
    status,
    cwd,
    entrypoint,
  }));
  const conversations = args.limit === undefined ? mapped : mapped.slice(0, args.limit);
  return { app: 'claude', conversations, warnings: [], ...(issues.length ? { issues } : {}) };
}

export function validateSend(args) {
  if (args.transport !== undefined) {
    throw failure('transport is only supported when app is "codex".', 'invalid_argument');
  }
  if (typeof args.target_id !== 'string' || !args.target_id.trim()) {
    throw failure('An explicit Claude session ID is required.', 'invalid_argument');
  }
  return { to: { kind: 'claude', id: args.target_id }, draftExtra: {} };
}

export async function deliver({ route, messageId, message, who, context, config, signal, senderLabel: fromLabel, commit = fn => fn() }) {
  const endpoint = await resolveClaudeSession(route.to.id, {
    registryDir: config.registryDir,
    signal,
    probe: context.processProbe,
  });
  return commit(async () => {
    const source = context.manual === true ? 'User sent from Codex Desktop task'
      : who.kind === 'antigravity' ? 'From Antigravity conversation'
      : who.transport === 'terminal' ? 'From Codex terminal session' : 'From Codex Desktop task';
    // A terminal/queue return path on Windows is explicit. Neither a carrier nor a matching ID
    // identifies the caller's host across SSH; do not invent a local or remote return address.
    const hint = context.manual === true || who.kind === 'antigravity' ? '' : config.platform === 'darwin' ? '; reply host unverified'
      : who.transport === 'terminal' && config.platform === 'win32' ? '; reply transport unverified' : '';
    const notice = collaboratorNotice(
      `[${source} ${quoted(route.from.id)}; bridge message ${quoted(messageId)}${hint}]`,
      message,
      context.manual === true ? 'human' : 'peer',
    );
    return sendToClaude({
      ...endpoint,
      message: notice,
      senderName: fromLabel ?? formatSenderLabel(who.kind, route.from.id),
      stateDir: config.stateDir,
      signal,
      probe: context.processProbe,
    });
  });
}

export async function doctor(context, config, state = {}) {
  const { who, callerProbeError, signal = context.signal, budgetMs = DOCTOR_INBOX_MS } = state;
  const checks = [];
  const add = (name, status, detail, reason) => checks.push({ name, status, detail, ...(status === 'pass' ? {} : { reason }) });
  const result = await verifiedClaudeSessions({
    registryDir: config.registryDir,
    signal,
    probe: context.processProbe,
    skipPid: callerProbeError ? context.parentPid ?? process.ppid : undefined,
    known: who?.endpoint,
    firstOnly: true,
    budgetMs,
  });
  const registryIssue = result.issues.find(item => item.reason === 'state_unavailable');
  add('claude_registry', registryIssue ? (result.candidates ? 'warning' : 'fail') : result.candidates ? 'pass' : 'fail',
    registryIssue ? 'Claude registrations could not all be read.'
      : result.candidates ? 'Claude registrations were found; inbox connectivity is checked separately.'
      : 'No eligible Claude session is registered.', registryIssue?.reason ?? 'target_unavailable');
  const inboxAvailable = result.sessions.length > 0;
  // A slow or busy inbox proves nothing about the window: the check is inconclusive, not failed.
  const slow = ['target_unverified', 'target_busy'].find(reason => result.details[reason]);
  const failed = result.issues.find(item => item.reason !== 'state_unavailable')?.reason;
  const reason = callerProbeError || slow ? 'target_unverified' : failed ?? 'target_unavailable';
  // An inconclusive detail is already a plain fact ("…in time. Its availability is inconclusive."),
  // so it stays whole; a definite failure keeps only its observation, the repair goes to diagnosis.
  const observation = (slow ? result.details[slow] : doctorFact(result.details[failed]))?.replace(/\b(?:chosen|selected) Claude\b/g, 'registered Claude');
  add('claude_inbox', inboxAvailable ? 'pass' : reason === 'target_unverified' ? 'warning' : 'fail',
    inboxAvailable ? 'A verified Claude inbox accepts local connections. No message was sent; inbound policy was not tested.'
      : observation ?? (reason === 'target_unverified' ? 'Claude inbox availability could not be verified.'
      : 'No eligible Claude inbox was verified.'), reason);
  let diagnosis;
  if (who?.kind === 'codex' && !inboxAvailable && !slow) {
    if (registryIssue && !result.candidates) {
      diagnosis = { reason: registryIssue.reason, next_action: 'Check read access to the Claude session registry configured for the bridge.' };
    } else if (!registryIssue && result.issues.every(issue => issue.reason === 'target_unavailable')) {
      // For a registered inbox, use the action its verifier actually observed. Distinct
      // candidates can have unrelated causes; without a target, do not choose among them.
      const next_action = !result.candidates ? 'Check the Peer address in /status from a Claude Code conversation you want to reach.'
        : result.candidates === 1 ? result.details[reason]?.slice(doctorFact(result.details[reason]).length).trim() : undefined;
      if (next_action) diagnosis = { reason, next_action };
    }
  }
  return { checks, inboxAvailable, reachable: inboxAvailable, diagnosis };
}

// Standardized provider export
export const claudeProvider = Object.freeze({
  id,
  displayName,
  direction,
  maxListLimit,
  ledgerId,
  senderEndpoint,
  senderLabel,
  clientName,
  list,
  validateSend,
  deliver,
  doctor,
});

export default claudeProvider;
