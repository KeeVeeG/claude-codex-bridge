import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getBridgeConversation, historyWarnings, listAllBridgeContacts } from './bridge-history.mjs';
import { checkSettlementCapacity, createSession, finishMessage, listMessages, lookupMessage, recordMessage, repairSettlement, retainSettlement } from './call-store.mjs';
import { ensureCall, isCancelledError, remainingMs, startCall, throwIfStopped, waitForSettlement } from './call-time.mjs';
import { publicDelivery } from './delivery.mjs';
import { legacyEnvironmentWarnings } from './legacy-environment.mjs';
import { manualSend, retryManualNotice } from './manual-service.mjs';
import { REASONS, errorOutcome, failure, outcome, sendErrorText } from './outcome.mjs';
import { hasAntigravityCallerMetadata, resolveAntigravityCaller } from './providers/antigravity/caller.mjs';
import { callerSessionId, resolveClaudeCaller } from './providers/claude/sessions.mjs';
import { publishCodexHost } from './providers/codex/host.mjs';
import { codexIdentity, codexThreadId, hasCodexCallerMetadata, shouldReportTerminalUnavailable } from './providers/codex/index.mjs';
import { antigravityProvider, claudeProvider, codexProvider, DEFAULT_PANEL_APP, getProvider, panelProviderDescriptors, PEER_PROVIDER_IDS, PROVIDERS } from './providers/index.mjs';
import { ensureStateDirectory, stateDirectoryPrivacyWarning, stateDirectoryWarning } from './state-directory.mjs';
import { inspectStateLocks } from './state-lock.mjs';
import { defaultStateDir, ledgerAt } from './store.mjs';

export { codexIdentity, hasCodexCallerMetadata, shouldReportTerminalUnavailable };

/** Result metadata key for the panel's full catalog; MCP hosts give `_meta` to the UI, not the model. */
export const PANEL_CATALOG = 'multi-agent-bridge/catalog';

function settings(context) {
  const env = context.env || process.env;
  return {
    env,
    sshSpawn: context.sshSpawn,
    platform: context.platform ?? process.platform,
    stateDir: context.stateDir || defaultStateDir({ env }),
    registryDir: context.registryDir || env.MULTI_AGENT_BRIDGE_REGISTRY_DIR ||
      (env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, 'sessions') : undefined),
    daemon: context.daemon,
    daemonVersion: context.daemonVersion,
    desktop: context.desktop,
    queue: context.queue,
    antigravity: context.antigravity,
  };
}

// An inherited pipe or startup thread ID is a diagnostic hint only. Neither identifies the conversation.
const missingCodexContext = 'No per-call Codex task context, verified Claude Code parent, or Antigravity conversation identity identifies this call. Open the bridge in the intended conversation and run the tool there.';
const codexHint = env => !env.CLAUDE_CODE_MESSAGING_SOCKET && Boolean(env.CODEX_APP_TOOLS_PIPE_PATH || env.CODEX_THREAD_ID);
const ambientAntigravityHint = env => !env.CLAUDE_CODE_MESSAGING_SOCKET && Boolean(
  env.ANTIGRAVITY_CONVERSATION_ID || (env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN),
);
function hasExplicitAntigravityCaller(meta, env, context = {}) {
  let hasAgMeta = false;
  try { hasAgMeta = hasAntigravityCallerMetadata(meta); } catch { hasAgMeta = true; }
  return hasAgMeta || Boolean(context.antigravityClient) || env.MULTI_AGENT_BRIDGE_CLIENT === 'antigravity';
}
function hasRegisteredClaudeParent(context, config) {
  return context.claudeClient === true ||
    Boolean(config.env.CLAUDE_CODE_MESSAGING_SOCKET) ||
    context.callerSessionId != null ||
    callerSessionId({ registryDir: config.registryDir, parentPid: context.parentPid ?? process.ppid }) !== null;
}
function shouldUseAntigravityCaller(context, config, meta) {
  if (config.env.CLAUDE_CODE_MESSAGING_SOCKET || context.claudeClient === true) return false;
  if (hasExplicitAntigravityCaller(meta, config.env, context)) return true;
  return ambientAntigravityHint(config.env) && !codexHint(config.env) && !hasRegisteredClaudeParent(context, config);
}

const hasReason = reason => typeof reason === 'string' && Object.hasOwn(REASONS, reason);

function assertNotClaudeSubagent(meta) {
  if (meta && (Object.hasOwn(meta, 'claudecode/agentId') || Object.hasOwn(meta, 'claudecode/parentToolUseId'))) {
    throw failure('Only main Claude Code conversations may use bridge tools; subagent calls are refused.', 'access_denied');
  }
}

async function identifyCaller(context, config, toolCallInfo) {
  const meta = context.metadata || {};
  const hasCodexMetadata = hasCodexCallerMetadata(meta);
  const notClaude = !config.env.CLAUDE_CODE_MESSAGING_SOCKET && context.claudeClient !== true;
  if (notClaude && config.env.CODEX_APP_TOOLS_PIPE_PATH && hasCodexMetadata) {
    return { kind: 'codex', transport: 'desktop', ...codexIdentity(meta, config.env) };
  }
  if (notClaude && hasCodexMetadata) {
    const threadId = codexThreadId(meta);
    // The host supplies identity per call. Historical originator/source fields and
    // daemon availability cannot verify which client currently owns this caller.
    return { kind: 'codex', transport: 'terminal', threadId };
  }
  if (shouldUseAntigravityCaller(context, config, meta)) {
    return resolveAntigravityCaller({
      metadata: meta,
      env: config.env,
      stateDir: config.stateDir,
      toolName: toolCallInfo?.name,
      args: toolCallInfo?.args,
      signal: context.signal,
      antigravity: config.antigravity,
      antigravityClient: Boolean(context.antigravityClient),
      verify: Boolean(toolCallInfo?.verify),
      allowSessionFallback: !['send', 'list_deliveries'].includes(toolCallInfo?.name),
    });
  }
  assertNotClaudeSubagent(meta);
  const endpoint = await resolveClaudeCaller({
    registryDir: config.registryDir,
    parentPid: context.parentPid ?? process.ppid,
    socketPath: config.env.CLAUDE_CODE_MESSAGING_SOCKET,
    signal: context.signal,
    probe: context.processProbe,
  }).catch(error => {
    if (codexHint(config.env) && !hasCodexMetadata && ['caller_invalid', 'caller_unverified', 'identity_check_unavailable', 'state_unavailable'].includes(error.reason)) {
      throw failure(missingCodexContext, error.reason, { missingTaskContext: true });
    }
    throw error;
  });
  // A call admitted for one conversation never runs as another after the window switched (A201).
  if (context.callerSessionId === null) throw failure('Could not identify this Claude Code conversation when the request arrived. Retry the same call from the intended conversation.', 'caller_unverified');
  if (context.callerSessionId !== undefined && endpoint.sessionId !== context.callerSessionId) {
    throw failure('This Claude Code window switched to another conversation while the call was waiting. Repeat the call from the intended conversation.', 'caller_changed');
  }
  return { kind: 'claude', endpoint };
}

async function caller(context, config, { publish = false, toolCallInfo } = {}) {
  const who = await identifyCaller(context, config, toolCallInfo);
  // Catalog and history are read-only. Ordinary sends publish only after their replay lookup;
  // an explicit notice retry can publish here. Terminal callers have no endpoint to publish.
  if (publish && who.kind === 'codex' && who.transport === 'desktop') {
    await publishCodexHost({ signal: context.signal, stateDir: config.stateDir, pipePath: who.pipePath, threadId: who.threadId });
  }
  return who;
}

const sender = who => getProvider(who.kind).senderEndpoint(who);
const senderLedgerId = who => getProvider(who.kind).ledgerId(who);

function senderLedger(who, config, signal) {
  const threadId = senderLedgerId(who);
  ensureStateDirectory(config.stateDir);
  // A stable user-owned directory avoids binding a conversation's history to
  // the plugin cache or whichever project happened to launch its MCP server.
  return createSession({ stateDir: config.stateDir, threadId, cwd: config.stateDir }, signal);
}

function inspectStateDirectory(stateDir) {
  const directory = path.resolve(stateDir);
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid state directory');
    fs.accessSync(directory, fs.constants.R_OK | fs.constants.W_OK);
    // A writable volume can still reject the exclusive hard link used by every released writer.
    // Only probe an existing state directory; nothing is created in an unselected parent.
    const probe = fs.mkdtempSync(path.join(directory, '.link-check-'));
    const file = path.join(probe, 'source'), link = path.join(probe, 'linked');
    try {
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      try { fs.linkSync(file, link); } catch {
        return { status: 'fail', detail: 'The state directory cannot create the hard links required for writer locks. Use a private writable local volume with hard-link support in all apps; stop all bridge sessions before moving state.' };
      }
    } finally {
      for (const entry of [link, file]) try { fs.unlinkSync(entry); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      fs.rmdirSync(probe);
    }
    return { status: 'pass', detail: 'The shared state directory supports reading, writing and writer locks.' };
  } catch (error) {
    if (error.code !== 'ENOENT') return { status: 'fail', detail: 'The shared state location must be a readable, writable real directory. Check its configuration and permissions.' };
  }
  let ancestor = path.dirname(directory);
  for (;;) {
    try {
      const stat = fs.lstatSync(ancestor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid state parent');
      fs.accessSync(ancestor, fs.constants.R_OK | fs.constants.W_OK);
      return { status: 'warning', detail: 'The state directory does not exist yet. An ancestor is accessible; directory creation and writer locks have not been tested.' };
    } catch (error) {
      if (error.code !== 'ENOENT' || path.dirname(ancestor) === ancestor) {
        return { status: 'fail', detail: 'The shared state directory cannot be created under its configured parent. Check the location and permissions.' };
      }
      ancestor = path.dirname(ancestor);
    }
  }
}

const issuesOf = checks => checks.filter(check => check.status !== 'pass')
  .map(({ name, status, reason }) => ({ check: name, status, reason: reason ?? 'internal_error' }));

// Native diagnostic prose leads with an observation, followed by any repair instructions.
function doctorFact(detail) {
  const end = detail?.indexOf('. ');
  return end >= 0 ? detail.slice(0, end + 1) : detail;
}

// Diagnostic sub-budgets: each group of checks ends inconclusive, never false, when its budget runs out.
const DOCTOR_BUDGETS = { callerMs: 20_000, claudeInboxMs: 4500 };

/** Diagnose local configuration and transports, registering only verified Desktop
 * callers. Never send prompts or return credentials and local addresses.
 */
async function bridgeDoctor(context, config) {
  const signal = context.signal;
  throwIfStopped(signal);
  const checks = [];
  const add = (name, status, detail, reason) => checks.push({ name, status, detail, ...(status === 'pass' ? {} : { reason }) });
  const supportedPlatform = ['win32', 'darwin'].includes(config.platform);
  add('platform', supportedPlatform ? 'pass' : 'fail',
    config.platform === 'win32' ? 'Claude Code, Codex, and Google Antigravity transports are supported on Windows.'
      : config.platform === 'darwin' ? 'macOS uses Claude Unix inboxes, Google Antigravity loopback hosts, and an operator-configured Codex SSH host.'
      : 'Multi-Agent Bridge transports and process identity verification are supported on Windows and macOS.', 'setup_incomplete');
  const state = inspectStateDirectory(config.stateDir);
  checks.push({ name: 'state_directory', ...state, ...(state.status === 'pass' ? {}
    : { reason: state.status === 'fail' ? 'state_unavailable' : 'setup_incomplete' }) });
  // The ACL probe picks its directory now but waits for a PowerShell child, so it runs beside the
  // other checks and keeps its place in the report.
  const privacyAt = checks.length;
  const privacy = state.status === 'fail' ? Promise.resolve()
    : stateDirectoryPrivacyWarning(config.stateDir, { signal }).catch(error => { throwIfStopped(signal); throw error; });
  privacy.catch(() => {});
  const migrationWarning = stateDirectoryWarning(config.stateDir);
  if (migrationWarning) add('state_migration', 'warning', migrationWarning, 'setup_incomplete');
  for (const warning of legacyEnvironmentWarnings(config.env)) add('legacy_environment', 'warning', warning, 'setup_incomplete');
  let application = (config.env.CLAUDE_CODE_MESSAGING_SOCKET || context.claudeClient === true) ? 'claude'
    : config.env.CODEX_APP_TOOLS_PIPE_PATH ? 'codex'
    : shouldUseAntigravityCaller(context, config, context.metadata || {}) ? 'antigravity' : 'unknown';
  let who;
  let callerProbeError;
  let callerDiagnosis;
  const callerBudget = startCall({ cancelSignal: signal, deadlineMs: Math.min(DOCTOR_BUDGETS.callerMs, remainingMs(signal)) });
  try {
    who = await identifyCaller({ ...context, signal: callerBudget.signal }, config, { name: 'bridge_doctor', args: {}, verify: false });
    application = who.kind;
    add('caller', 'pass', 'The calling conversation has a verified runtime identity.');
  } catch (error) {
    throwIfStopped(signal);
    if (error.reason === 'caller_unverified' || error.code === 'BRIDGE_DEADLINE') {
      if (error.application) application = error.application;
      const ambiguous = codexHint(config.env) && !hasCodexCallerMetadata(context.metadata);
      if (!ambiguous && !error.application && application !== 'antigravity') application = 'claude';
      callerProbeError = error.reason === 'caller_unverified' ? error
        : failure(ambiguous ? missingCodexContext
          : application === 'antigravity'
            ? 'Could not verify this Antigravity conversation within the diagnostic time budget. Retry the same call.'
            : 'Could not verify this Claude Code conversation within the diagnostic time budget. Retry the same call.', 'caller_unverified');
      add('caller', 'warning', callerProbeError.message, 'caller_unverified');
      callerDiagnosis = { reason: 'caller_unverified', next_action: 'Run bridge_doctor again from the same conversation when it responds.' };
    } else {
      if (error.application) application = error.application;
      const specific = error.missingTaskContext || ['access_denied', 'caller_invalid', 'caller_changed', 'identity_check_unavailable'].includes(error.reason);
      add('caller', 'fail', specific ? error.message : application === 'unknown'
        ? 'No caller identity is available. Run this tool from the intended Claude Code, Codex, or Antigravity conversation.'
        : application === 'codex'
        ? 'This call has no valid Codex task context. Run the tool from an open Codex task with the bridge enabled.'
        : application === 'antigravity'
        ? 'The calling Antigravity conversation could not be verified. Check Antigravity hooks or conversation metadata.'
        : 'The direct Claude parent session could not be verified. Open the bridge in the intended Claude Code session.',
      hasReason(error.reason) ? error.reason : 'caller_invalid');
      const next_action = error.missingTaskContext ? 'Run bridge_doctor from the intended open conversation with the bridge enabled.' : {
        caller_invalid: 'Run bridge_doctor from the intended open conversation with the bridge enabled.',
        caller_changed: 'Run bridge_doctor from the conversation you intended to use.',
        identity_check_unavailable: 'Check that the bridge can read the Claude Code process identity on this system.',
        state_unavailable: application === 'antigravity'
          ? 'Check read access to the shared state directory and Antigravity caller correlation store.'
          : 'Check read access to the Claude session registry configured for the bridge.',
      }[error.reason];
      if (typeof next_action === 'string') callerDiagnosis = { reason: error.reason, next_action };
    }
  } finally {
    callerBudget.dispose();
  }
  throwIfStopped(signal);
  let stateDiagnosis = state.status === 'fail'
    ? { reason: 'state_unavailable', next_action: 'Check the configured state directory’s location, write access and hard-link support.' }
    : undefined;
  const desktopCaller = who?.kind === 'codex' && who.transport === 'desktop';
  if (state.status === 'pass') {
    const locations = [['host_lock', config.stateDir], ['order_lock', path.join(config.stateDir, 'order')]];
    if (who) {
      const owner = ledgerAt({ stateDir: config.stateDir, threadId: senderLedgerId(who) });
      locations.push(['sender_lock', owner.dir]);
      if (who.kind === 'codex') {
        const manualOwnerDir = path.join(config.stateDir, 'manual', owner.key);
        locations.push(['manual_lock', manualOwnerDir]);
        for (const peerId of PEER_PROVIDER_IDS) {
          if (peerId === DEFAULT_PANEL_APP) continue;
          const partitionDir = path.join(manualOwnerDir, peerId);
          if (fs.existsSync(partitionDir)) locations.push([`manual_lock_${peerId}`, partitionDir]);
        }
      }
    }
    for (const [name, directory] of locations) {
      const issue = await inspectStateLocks(directory, { signal });
      if (!issue) continue;
      const outbound = name === 'host_lock' ? desktopCaller : who && !name.startsWith('manual_lock');
      add(name, issue.status, outbound ? issue.detail : doctorFact(issue.detail), 'state_unavailable');
      if (outbound && issue.status === 'fail') stateDiagnosis ??= {
        reason: 'state_unavailable', next_action: 'Consult docs/REFERENCE.md’s shared-state lock recovery guidance before sending.',
      };
    }
  }
  let registrationError;
  if (state.status !== 'fail' && desktopCaller) {
    try { await publishCodexHost({ signal: context.signal, stateDir: config.stateDir, pipePath: who.pipePath, threadId: who.threadId }); }
    catch (error) {
      throwIfStopped(signal);
      registrationError = error;
      const busy = error.reason === 'state_busy' || error.code === 'HOST_CHANGED';
      add('codex_registration', busy ? 'warning' : 'fail', 'The verified Codex Desktop task could not be registered.', busy ? 'state_busy' : 'state_unavailable');
    }
  }
  const agRelevant = await antigravityProvider.isRelevant(config, { who, application, signal });
  const [permissions, codex, claude, antigravity] = await Promise.all([
    privacy,
    codexProvider.doctor(context, config, { who, signal }),
    claudeProvider.doctor(context, config, { who, callerProbeError: application === 'claude' ? callerProbeError : undefined, signal, budgetMs: DOCTOR_BUDGETS.claudeInboxMs }),
    agRelevant ? antigravityProvider.doctor(context, config, { who, signal }) : Promise.resolve(null),
  ]);
  if (registrationError && (registrationError.reason === 'state_unavailable' ||
      ['EACCES', 'EROFS', 'ENOSPC', 'EDQUOT'].includes(registrationError.code) ||
      codex.checks.some(check => check.name === 'codex_registry' && check.reason === 'state_unavailable'))) {
    stateDiagnosis ??= { reason: 'state_unavailable', next_action: 'Check the shared state directory and its saved Codex Desktop endpoint records.' };
  }
  if (permissions) checks.splice(privacyAt, 0, { name: 'state_permissions', status: 'warning', detail: permissions, reason: 'setup_incomplete' });
  const codexReachable = codex.reachable;
  const claudeReachable = claude.reachable;
  const antigravityReady = Boolean(antigravity?.reachable) && Boolean(antigravity?.binaryAvailable);
  const downgradePeer = peerChecks => peerChecks.map(check => (
    check.status === 'fail' && check.reason !== 'state_unavailable' ? { ...check, status: 'warning' } : check
  ));
  const codexChecks = ((who?.kind === 'antigravity' && claudeReachable) || (who?.kind === 'claude' && antigravityReady)) && !codexReachable
    ? downgradePeer(codex.checks)
    : codex.checks;
  const claudeChecks = ((who?.kind === 'antigravity' && codexReachable) || (who?.kind === 'codex' && antigravityReady)) && !claudeReachable
    ? downgradePeer(claude.checks)
    : claude.checks;
  const antigravityChecks = antigravity
    ? (((who?.kind === 'claude' && codexReachable) || (who?.kind === 'codex' && claudeReachable)) && !antigravityReady
        ? downgradePeer(antigravity.checks)
        : antigravity.checks)
    : [];
  checks.push(...codexChecks, ...claudeChecks, ...antigravityChecks);
  const codexUnused = !codex.checks.some(c => c.name === 'codex_registry' && c.status === 'pass') &&
    codex.diagnosis?.reason !== 'protocol_incompatible' &&
    codex.diagnosis?.reason !== 'state_unavailable';
  let outboundDiagnosis;
  if (who?.kind === 'claude') {
    if (!codexReachable && !antigravityReady) {
      outboundDiagnosis = (antigravity?.diagnosis && (!codex.diagnosis || codexUnused))
        ? antigravity.diagnosis
        : (codex.diagnosis ?? antigravity?.diagnosis);
    }
  } else if (who?.kind === 'codex') {
    if (!claudeReachable && !antigravityReady) {
      const claudeUnused = claude.checks.some(c => c.name === 'claude_registry' && c.status === 'fail' && c.reason === 'target_unavailable');
      outboundDiagnosis = (antigravity?.diagnosis && (!claude.diagnosis || claudeUnused))
        ? antigravity.diagnosis
        : (claude.diagnosis ?? antigravity?.diagnosis);
    }
  } else if (who?.kind === 'antigravity') {
    outboundDiagnosis = antigravity?.diagnosis ?? (!claudeReachable && !codexReachable
      ? ((!codexUnused && codex.diagnosis)
        ? codex.diagnosis
        : { reason: 'route_unavailable', next_action: 'Start a live Claude Code session or Codex task so Antigravity has a reachable peer.' })
      : undefined);
  }
  const diagnosis = stateDiagnosis ?? callerDiagnosis ?? outboundDiagnosis;
  // Symmetric 2-app readiness: each caller needs its own side plus at least one reachable peer.
  const ready = !who || registrationError || !checks.every(check => check.status !== 'fail')
    ? false
    : who.kind === 'antigravity'
      ? antigravityReady && (claudeReachable || codexReachable)
      : who.kind === 'claude'
        ? claudeReachable && (codexReachable || antigravityReady)
        : who.kind === 'codex'
          ? codexReachable && (claudeReachable || antigravityReady)
          : false;
  const client = who ? getProvider(who.kind).clientName(who) : 'unknown';
  return {
    application,
    ready,
    checks: checks.map(({ reason, ...check }) => check),
    issues: issuesOf(checks),
    ...(diagnosis ? { diagnosis } : {}),
    ...(context.pluginUpdate ? { client } : {}),
  };
}

/** Errors a transport adapter raised without naming a reason, classified by their typed fields. */
function transportReason(error, signal, provider) {
  if (hasReason(error.reason)) return error.reason;
  if (signal?.reason?.code === 'BRIDGE_OUTPUT_BUSY') return 'server_busy';
  if (error.code === 'BRIDGE_DEADLINE') return 'deadline';
  // An adapter's own abort error does not say whether the client cancelled or the deadline passed.
  if (isCancelledError(error)) return signal?.reason?.code === 'BRIDGE_DEADLINE' ? 'deadline' : 'cancelled';
  const classified = provider?.classifyError?.(error);
  if (classified) return classified;
  // A JSON-RPC refusal that the adapter proved happened before acceptance.
  if (typeof error.code === 'number' || error.rpcCode !== undefined) return 'request_rejected';
  return 'internal_error';
}

const explicitRouteAdvice = 'Confirm with the user whether the session is open in Desktop or CLI. Send on that explicit transport with a new message_id, without the retry flag.';

/** The answer for an exact earlier attempt with this message_id; only a submitted one is a result. */
function replay(record) {
  if (record.status === 'submitted') return { delivery: publicDelivery(record), outcome: outcome('already_submitted', { record }) };
  if (record.status === 'failed' && hasReason(record.reason) && REASONS[record.reason].delivered === false) {
    const repair = record.retry === 'new_id' ? explicitRouteAdvice : record.reason === 'queued_message_too_long' ? 'Shorten the message and use a new ID.' : 'To retry after fixing the cause, use retry_failed: true with the original ID, route and text.';
    throw failure(`No new send was made. This ID has a recorded no-write failure. ${repair}`, record.reason, { outcome: outcome(record.reason, { record }) });
  }
  const [text, reason] = record.status === 'sending'
    ? ['No new send was made: the first attempt with this message_id is still in progress. Let it finish, then check list_deliveries.', 'in_flight']
    : record.status === 'uncertain'
    ? ['No new send was made: this message_id has uncertain delivery, so the first attempt may have arrived. Check the receiving conversation and list_deliveries before sending again.', 'prior_uncertain']
    : ['No new send was made: this message_id has a failed attempt that an earlier bridge version recorded without its cause. It may have arrived even if it is not visible yet. Check the receiving conversation and list_deliveries.', 'prior_failed'];
  throw Object.assign(new Error(text), { reason, outcome: outcome(reason, { record }) });
}

async function listConversations(args, context, config) {
  const provider = getProvider(args.app);
  if (!provider) throw failure('app must be "claude", "codex", or "antigravity".', 'invalid_argument');
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > provider.maxListLimit)) {
    throw failure(`limit must be an integer from 1 to ${provider.maxListLimit}${args.app === 'codex' ? ' for codex' : ''}.`, 'invalid_argument');
  }
  const meta = context.metadata || {};
  assertNotClaudeSubagent(meta);
  const notClaude = !config.env.CLAUDE_CODE_MESSAGING_SOCKET && context.claudeClient !== true;
  const hasCodexMeta = hasCodexCallerMetadata(meta);
  const isAgCaller = notClaude && !hasCodexMeta && shouldUseAntigravityCaller(context, config, meta);
  // Best-effort consume a matching Antigravity PreToolUse entry so it doesn't linger,
  // without failing read-only listings of another app when caller identity isn't needed.
  if (isAgCaller) {
    try {
      await resolveAntigravityCaller({
        metadata: meta,
        env: config.env,
        stateDir: config.stateDir,
        toolName: 'list_conversations',
        args,
        signal: context.signal,
        antigravity: config.antigravity,
        antigravityClient: Boolean(context.antigravityClient),
        verify: false,
        allowSessionFallback: false,
      });
    } catch {
      // Listing another app does not require verified Antigravity caller identity.
    }
  }
  const needsCodexCaller = provider.listRequiresCaller && notClaude && !isAgCaller && (hasCodexMeta || codexHint(config.env));
  const who = needsCodexCaller
    ? await caller(context, config, { publish: false, toolCallInfo: { name: 'list_conversations', args, verify: false } })
    : undefined;
  return provider.list(args, who ? { ...context, who } : context, config);
}

async function sendMessage(args, context, config, who) {
  const signal = context.signal;
  const provider = getProvider(args.app);
  if (!provider) throw failure('app must be "claude", "codex", or "antigravity".', 'invalid_argument');
  if (args.transport !== undefined && args.app !== 'codex') {
    throw failure('transport is only supported when app is "codex".', 'invalid_argument');
  }
  if (who.kind === args.app) {
    throw failure(`Cannot send to the same application (${args.app}); choose a different target app.`, 'wrong_tool');
  }
  // Refuse malformed UTF-16 before a preflight, shadow or child CLI could reinterpret it as U+FFFD.
  if (typeof args.message !== 'string' || !args.message.isWellFormed()) throw failure('Message text must be valid Unicode. Correct it before sending.', 'invalid_argument');
  const target = provider.validateSend(args, context, config);
  const senderProvider = getProvider(who.kind);
  const route = { from: senderProvider.senderEndpoint(who), to: target.to };
  const draft = { direction: provider.direction, message: args.message, route, manual: context.manual === true, ...target.draftExtra };
  // One read answers an exact earlier attempt before any recipient check: its result does not depend on
  // whether the recipient is still open (C01, A06), reading it writes nothing (D04), and the same read
  // finds the sender's ledger for the reservation below (O04).
  const lookup = await lookupMessage({ stateDir: config.stateDir, threadId: senderLedgerId(who) }, { id: args.message_id, ...draft }, { signal });
  const prior = await repairSettlement(lookup.session, lookup.prior, signal);
  const retryFailed = args.retry_failed === true && typeof args.message_id === 'string';
  if (args.retry_failed === true && !prior) throw failure('Retry requires an existing explicit message_id with a recorded no-write failure on this route. No new send was made.', 'invalid_argument');
  if (prior && retryFailed && prior.retryable && prior.requestedTransport !== draft.requestedTransport) {
    const bound = prior.requestedTransport ?? 'auto';
    throw failure(
      `No new send was made. This message_id is bound to transport "${bound}". Switching transport requires a fresh message_id without retry_failed.`,
      'invalid_argument',
      { record: prior },
    );
  }
  if (prior && !(retryFailed && prior.retryable && prior.requestedTransport === draft.requestedTransport)) {
    if (prior.interrupted) {
      let current;
      try { current = await recordMessage(lookup.session, { id: args.message_id, ...draft, expectedAttempt: prior.attemptId, reconcileOnly: true }, { signal }); } catch { /* remain inspect-only */ }
      if (current) return replay(current.message);
    }
    return replay(prior);
  }
  if (who.kind === 'codex' && who.transport === 'desktop') {
    await publishCodexHost({ signal: context.signal, stateDir: config.stateDir, pipePath: who.pipePath, threadId: who.threadId });
  }
  const messageId = args.message_id ?? crypto.randomUUID();
  return provider.deliver({
    target,
    route,
    messageId,
    message: args.message,
    who,
    context,
    config,
    signal,
    senderLabel: senderProvider.senderLabel(who),
    async commit(dispatch) {
      throwIfStopped(signal);
      checkSettlementCapacity();
      const session = lookup.session ?? await senderLedger(who, config, signal);
      throwIfStopped(signal);
      // The lookup above has just read this ledger, so the reservation goes straight to its lock.
      const reserved = await recordMessage(session, { id: messageId, ...draft, retryFailed, expectedAttempt: prior?.attemptId }, { signal });
      if (!reserved.created) return replay(reserved.message);
      const record = status => ({ id: messageId, status });
      let receipt;
      try {
        throwIfStopped(signal);
        receipt = await dispatch();
      } catch (error) {
        // Only a proven non-delivery is failed; anything that may have written stays uncertain.
        const reason = error.deliveryUnknown === true ? 'delivery_unconfirmed' : transportReason(error, signal, provider);
        const status = hasReason(reason) && REASONS[reason].delivered === false ? 'failed' : 'uncertain';
        let saved = true;
        const terminal = { status, route, attemptId: reserved.message.attemptId, error: error.message, ...(status === 'failed' ? { reason, ...(error.retry === 'new_id' ? { retry: 'new_id' } : {}) } : {}) };
        try { await waitForSettlement(finishMessage(session, messageId, terminal), signal); }
        catch { saved = false; retainSettlement(session, reserved.message, terminal); }
        // The record is still reserved until a disk-only repair. Do not suggest bypassing that repair.
        error.outcome = outcome(reason, { record: record(saved ? status : 'sending'), retry: !saved && status === 'failed' ? 'inspect' : terminal.retry });
        if (reason === 'queued_message_too_long' && saved) error.message += ' This ID is already reserved for the original text; use a new ID for the shorter message.';
        if (!saved) error.message = (terminal.retry === 'new_id' ? 'No message was sent. Inspect the original ID with list_deliveries before considering a route change.' : error.message) + ' The outcome could not be saved in the delivery record.';
        throw error;
      }
      try {
        const settled = await waitForSettlement(finishMessage(session, messageId, { status: 'submitted', route, attemptId: reserved.message.attemptId, ...(receipt ? { receipt } : {}) }), signal);
        return { delivery: publicDelivery(settled), outcome: outcome('submitted', { record: settled }) };
      } catch {
        // A rename can have committed before lock or temp cleanup failed. Return the authoritative
        // submission if it is readable; otherwise never claim a stale record state we have not seen.
        let saved;
        try { saved = (await waitForSettlement(lookupMessage({ stateDir: config.stateDir, threadId: senderLedgerId(who) }, { id: messageId, ...draft }, { signal }), signal)).prior; } catch {}
        if (saved?.status === 'submitted') return { delivery: publicDelivery(saved), outcome: outcome('submitted', { record: saved }) };
        retainSettlement(session, reserved.message, { status: 'submitted', route, ...(receipt ? { receipt } : {}) });
        // The transport took the message; only its record is missing or stale (R01).
        throw Object.assign(new Error('The message was submitted, but its delivery record could not be saved. Do not send it again; list_deliveries may show it as sending or uncertain.'),
          { reason: 'settlement_failed', outcome: outcome('settlement_failed', { record: saved }) });
      }
    },
  });
}

const SEND_TOOLS = new Set(['send', 'panel_send']);

export async function executeBridgeTool(name, args = {}, context = {}) {
  // Library callers and tests may bring no deadline; every call gets one (D02).
  const call = ensureCall(context.signal);
  try {
    return await runBridgeTool(name, args, { ...context, signal: call.signal });
  } catch (error) {
    if (!error.outcome && !error.reason && (['EROFS', 'ENOSPC', 'EDQUOT'].includes(error.code) ||
        ['open', 'read', 'write', 'stat', 'lstat', 'unlink', 'mkdir', 'link', 'rename', 'scandir', 'realpath'].includes(error.syscall))) {
      error = failure('The bridge could not read or save its records. Check free space and write access, then run bridge_doctor.', 'state_unavailable');
    }
    // Every send error says whether the message went out, in its outcome and in its text.
    if (SEND_TOOLS.has(name) && error instanceof Error) {
      error.outcome = errorOutcome(error);
      error.message = sendErrorText(error.message, error.outcome);
    }
    throw error;
  } finally {
    call.dispose();
  }
}

async function runBridgeTool(name, args, context) {
  throwIfStopped(context.signal);
  let config;
  try { config = settings(context); } catch (error) {
    // A split or inaccessible root must not be passed to a registry check or host publication.
    if (name !== 'bridge_doctor' || error.reason !== 'state_unavailable') throw error;
    const checks = [{ name: 'state_directory', status: 'fail', detail: error.message }];
    return { application: 'unknown', ready: false, checks, issues: issuesOf([{ ...checks[0], reason: error.reason }]),
      diagnosis: { reason: error.reason, next_action: 'Check that all apps select the same usable shared state directory.' } };
  }
  if (name === 'bridge_doctor') return bridgeDoctor(context, config);
  if (name === 'list_conversations') return listConversations(args, context, config);
  if (name === 'send') {
    if (!getProvider(args.app)) throw failure('app must be "claude", "codex", or "antigravity".', 'invalid_argument');
    if (args.transport !== undefined && args.app !== 'codex') {
      throw failure('transport is only supported when app is "codex".', 'invalid_argument');
    }
  }
  const publishesHost = name === 'panel_retry_notice';
  const who = await caller(context, config, { publish: publishesHost, toolCallInfo: { name, args, verify: SEND_TOOLS.has(name) } });
  if (['bridge_panel', 'panel_history', 'panel_send', 'panel_retry_notice'].includes(name)) {
    if (who.kind !== 'codex' || who.transport !== 'desktop') throw failure('The conversation panel is available only from a Codex Desktop chat.', 'wrong_tool');
    if (name === 'panel_send') return manualSend(args, context);
    if (name === 'panel_retry_notice') return retryManualNotice(args, context);
    if (name === 'panel_history') {
      if (args.session_id !== undefined && args.target_id !== undefined && args.session_id !== args.target_id) {
        throw failure('session_id and target_id must match when both are provided.', 'invalid_argument');
      }
      return getBridgeConversation({
        stateDir: config.stateDir,
        ownerThreadId: who.threadId,
        app: args.app ?? DEFAULT_PANEL_APP,
        sessionId: args.session_id ?? args.target_id,
        limit: args.limit,
        cursor: args.cursor,
        historyOrder: args.history_order,
        signal: context.signal,
      });
    }
    const providers = PEER_PROVIDER_IDS.map(id => PROVIDERS[id]);
    let allSessions = [];
    let fullWarnings = [];
    let publicWarnings = [];
    let nextCursor = null;
    if (args.cursor !== undefined) {
      const cursorProvider = providers.find(provider => provider.supportsCatalogCursor) ?? PROVIDERS[DEFAULT_PANEL_APP];
      const page = await cursorProvider.listPanelCatalog({
        config, context, ownerThreadId: who.threadId, cursor: args.cursor, signal: context.signal,
      });
      allSessions = page.sessions;
      fullWarnings = [...new Set(page.warnings)];
      publicWarnings = [...new Set([
        ...page.publicWarnings,
        ...page.warnings.filter(w => historyWarnings.includes(w)),
      ])];
      nextCursor = page.next_cursor ?? null;
    } else {
      const contactsResult = await listAllBridgeContacts({
        stateDir: config.stateDir, ownerThreadId: who.threadId, signal: context.signal,
      });
      const results = await Promise.all(providers.map(async provider => {
        const bucket = contactsResult.byApp.get(provider.id) ?? { contacts: new Map(), orders: new Map() };
        try {
          return await provider.listPanelCatalog({
            config,
            context,
            ownerThreadId: who.threadId,
            exchange: { contacts: bucket.contacts, orders: bucket.orders, warnings: [] },
            cursor: undefined,
            signal: context.signal,
          });
        } catch {
          throwIfStopped(context.signal);
          const fallbackSessions = [...bucket.contacts.entries()].map(([sessionId, lastContact]) => ({
            app: provider.id,
            session_id: sessionId,
            title: '',
            cwd: '',
            live: false,
            last_activity_at: null,
            last_contact_at: lastContact,
          }));
          const warning = `${provider.displayName} conversations could not be listed. Refresh to retry.`;
          return { sessions: fallbackSessions, warnings: [warning], publicWarnings: [warning], next_cursor: null };
        }
      }));
      const orderOf = row => contactsResult.byApp.get(row.app)?.orders.get(row.session_id) ?? 0;
      allSessions = results.flatMap(result => result.sessions).sort((left, right) =>
        orderOf(right) - orderOf(left) ||
        (right.last_activity_at ?? 0) - (left.last_activity_at ?? 0) ||
        left.app.localeCompare(right.app) ||
        left.session_id.localeCompare(right.session_id));
      fullWarnings = [...new Set([...contactsResult.warnings, ...results.flatMap(result => result.warnings)])];
      publicWarnings = [...new Set([
        ...contactsResult.warnings.filter(w => historyWarnings.includes(w)),
        ...results.flatMap(result => [
          ...result.publicWarnings,
          ...result.warnings.filter(w => historyWarnings.includes(w)),
        ]),
      ])];
      nextCursor = results.find(result => typeof result.next_cursor === 'string' && result.next_cursor)?.next_cursor ?? null;
    }
    // The model sees only what opens the panel: live sessions, which list_conversations already
    // shows it. Archived titles and project paths travel as UI-only result metadata (PR02).
    // config.toml is not the Enter action Codex applies (K03), so the 1.0 field names the safe mode.
    return {
      owner_thread_id: who.threadId,
      application: 'codex',
      default_app: DEFAULT_PANEL_APP,
      providers: panelProviderDescriptors({ publicOnly: true }),
      sessions: allSessions.filter(chat => chat.live),
      warnings: publicWarnings,
      composer_enter_behavior: 'cmdAlways',
      [PANEL_CATALOG]: {
        history_order: 'commit',
        default_app: DEFAULT_PANEL_APP,
        providers: panelProviderDescriptors(),
        sessions: allSessions,
        warnings: fullWarnings,
        next_cursor: nextCursor,
      },
    };
  }
  if (name === 'list_deliveries') {
    let deliveries = [], issues = [];
    try {
      ({ rows: deliveries, issues } = await listMessages(ledgerAt({ stateDir: config.stateDir, threadId: senderLedgerId(who) }),
        { limit: args.limit ?? 20, messageId: args.message_id }, sender(who), context.signal));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { application: who.kind, sender_id: sender(who).id, deliveries: deliveries.map(publicDelivery), ...(issues.length ? { issues } : {}) };
  }
  if (name !== 'send') throw failure('Unknown bridge tool', 'invalid_argument');
  const sent = await sendMessage(args, context, config, who);
  if (context.manual) return sent;
  // The public projection is fresh: change no reserved row, transport body, or panel receipt.
  if (args.include_message === false) delete sent.delivery.message;
  return { ...sent, summary: sent.delivery.accepted_into_queue
    ? 'Accepted into the recipient’s queue. No resend needed.'
    : 'Handed off; recipient outcome unknown.' };
}
