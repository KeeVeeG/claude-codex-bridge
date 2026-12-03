import { throwIfStopped } from './call-time.mjs';
import { failure } from './outcome.mjs';

const interactive = new Set(['cli', 'claude-desktop', 'claude-desktop-3p', 'claude-vscode']);
const idleMs = 30_000;
const changed = () => failure('Claude changed conversation or reloaded the receiving mod.', 'caller_changed');

function sameWindow(a, b) {
  return a.sessionId === b.sessionId && a.pid === b.pid && a.procStart === b.procStart &&
    a.pidDomain === b.pidDomain && a.entrypoint === b.entrypoint && a.socketPath === b.socketPath && a.token === b.token;
}

/** One connection to one Claude parent. A receiver instance owns its claim until settlement or retirement. */
export function claudeModReceiver({ resolve, open }) {
  let binding;
  let stopped = false;
  let revision = 0;

  async function retire(current) {
    if (!current || current !== binding) return;
    binding = undefined;
    revision++;
    clearTimeout(current.expiry);
    // Work belongs to this exact Claude window and mod instance.
    try { await current.inbox.close(); } catch { /* A later publication can replace the record. */ }
  }

  // The owning mod polls between prompts and renews while Claude holds one. Silence means
  // its module was unloaded or replaced, so release the window instead of keeping a queue nobody reads.
  function watch(current) {
    clearTimeout(current.expiry);
    current.expiry = setTimeout(() => {
      if (current.taking) watch(current); else void retire(current);
    }, idleMs);
    current.expiry.unref();
  }

  async function call(args, { metadata, callerSessionId, signal }) {
    // Claude supplies this metadata for $.mcp.call. A model tool_use has a different ID.
    // The marker is evidence only on this connection, after the OS identity check below.
    if (typeof metadata['claudecode/toolUseId'] !== 'string' || !metadata['claudecode/toolUseId'].startsWith('toolu_plugin_') ||
        Object.hasOwn(metadata, 'claudecode/agentId') || Object.hasOwn(metadata, 'claudecode/parentToolUseId')) {
      throw failure('Receiving requires a plugin call from the main Claude session.', 'access_denied');
    }
    const finishClaim = args.action === 'settle' || args.action === 'abandon';
    if ((finishClaim ? !args.id : 'id' in args) || (args.action === 'settle' ? typeof args.accepted !== 'boolean' : 'accepted' in args)) {
      throw failure('Settle and abandon require a claim ID. Only settle takes a confirmed disposition.', 'invalid_argument');
    }
    const observedRevision = revision, observedBinding = binding;
    const endpoint = await resolve(signal);
    throwIfStopped(signal);
    if (stopped || revision !== observedRevision || !interactive.has(endpoint.entrypoint) ||
        !callerSessionId || callerSessionId !== endpoint.sessionId || args.session_id !== endpoint.sessionId) throw changed();
    if (binding && !sameWindow(binding.endpoint, endpoint)) {
      if (binding !== observedBinding || args.action !== 'take') throw changed();
      void retire(binding); // Detaches now; generation-checked disk cleanup need not delay the new chat.
    }
    if (binding && binding.instance !== args.instance) throw failure('Another mod instance owns this receiver.', 'access_denied');
    if (args.action === 'close') {
      // An earlier take can still be proving its caller while the mod is being unloaded.
      if (!binding) revision++;
      await retire(binding);
      return {};
    }
    if (!binding) {
      // The receiver may have expired after a successful settlement whose reply was lost.
      if (finishClaim || args.action === 'renew') return {};
      if (args.action !== 'take') throw changed();
      binding = { endpoint, instance: args.instance, inbox: open(endpoint) };
    }
    const current = binding;
    watch(current);
    if (args.action === 'renew') {
      current.inbox.renew();
      return {};
    }
    if (finishClaim) {
      if (current.last?.id === args.id && current.last.action === args.action && current.last.accepted === args.accepted) return {};
      if (current.claim?.id !== args.id) throw failure('This message is not claimed by this mod instance.', 'invalid_argument');
      const settled = args.action === 'settle' ? current.inbox.settle(args.id, args.accepted) : current.inbox.abandon(args.id);
      current.claim = undefined;
      if (settled === false) throw failure('The inbox no longer owns this claim.', 'delivery_unconfirmed');
      current.last = { id: args.id, action: args.action, accepted: args.accepted };
      return {};
    }
    if (current.taking) throw failure('This receiver already has a poll in progress.', 'target_busy');
    current.taking = true;
    try {
      // A take or its final identity proof can lose its response. Until the same instance
      // settles, return that claim again, after rechecking the live window each time.
      const item = current.claim ?? await current.inbox.take({ signal });
      if (binding !== current) throw changed();
      if (!item) return {};
      current.claim = item;
      const latest = await resolve(signal);
      throwIfStopped(signal);
      if (binding !== current || !sameWindow(endpoint, latest)) throw changed();
      return current.claim === item ? { id: item.id, text: item.text, recoverable: true } : {};
    } catch (error) {
      if (error.reason === 'caller_changed') void retire(current);
      throw error;
    } finally {
      current.taking = false;
    }
  }

  return { call, close() { stopped = true; return retire(binding); } };
}
