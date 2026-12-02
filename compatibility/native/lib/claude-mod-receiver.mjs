import { throwIfStopped } from './call-time.mjs';
import { failure } from './outcome.mjs';

const interactive = new Set(['cli', 'claude-desktop', 'claude-desktop-3p', 'claude-vscode']);
const idleMs = 30_000;
// A busy Claude turn may delay prompt submission. Keep its claim until after the sender's 55s call deadline.
const claimedMs = 65_000;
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
    // Closing disconnects the sender without a receipt. Registration cleanup is best effort.
    try { await current.inbox.close(); } catch { /* A later publication can replace the record. */ }
  }

  function expire(current, ms) {
    clearTimeout(current.expiry);
    current.expiry = setTimeout(() => { void retire(current); }, ms);
    current.expiry.unref();
  }

  async function call(args, { metadata, callerSessionId, signal }) {
    // Claude supplies this metadata for $.mcp.call. A model tool_use has a different ID.
    // The marker is evidence only on this connection, after the OS identity check below.
    if (typeof metadata['claudecode/toolUseId'] !== 'string' || !metadata['claudecode/toolUseId'].startsWith('toolu_plugin_') ||
        Object.hasOwn(metadata, 'claudecode/agentId') || Object.hasOwn(metadata, 'claudecode/parentToolUseId')) {
      throw failure('Receiving requires a plugin call from the main Claude session.', 'access_denied');
    }
    if (args.action === 'settle' ? !args.id || typeof args.accepted !== 'boolean' : 'id' in args || 'accepted' in args) {
      throw failure('Only settlement takes a claim ID and a confirmed disposition.', 'invalid_argument');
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
      if (args.action !== 'take') throw changed();
      binding = { endpoint, instance: args.instance, inbox: open(endpoint) };
    }
    const current = binding;
    if (args.action === 'settle') {
      if (current.claim !== args.id) throw failure('This message is not claimed by this mod instance.', 'invalid_argument');
      const settled = current.inbox.settle(args.id, args.accepted);
      current.claim = undefined;
      expire(current, idleMs);
      if (settled === false) throw failure('The sender no longer owns this claim.', 'delivery_unconfirmed');
      return {};
    }
    if (current.taking || current.claim) throw failure('This receiver already has a poll or message in progress.', 'target_busy');
    clearTimeout(current.expiry);
    current.taking = true;
    try {
      const item = await current.inbox.take({ signal });
      if (binding !== current) throw changed();
      if (!item) return {};
      current.claim = item.id;
      const latest = await resolve(signal);
      throwIfStopped(signal);
      if (binding !== current || !sameWindow(endpoint, latest)) throw changed();
      return { id: item.id, text: item.text };
    } catch (error) {
      if (current.claim) void retire(current); // Final proof failed. Never transfer or replay the claim.
      throw error;
    } finally {
      current.taking = false;
      if (binding === current) expire(current, current.claim ? claimedMs : idleMs);
    }
  }

  return { call, close() { stopped = true; return retire(binding); } };
}
