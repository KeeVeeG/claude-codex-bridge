// Claude supplies the validated userConfig values at activation and reloads the
// module when they change. Project settings cannot enable this option.
const RETRY_MS = 15_000;

async function permitsInbox($) {
  const key = "crossSessionInbound";
  const [merged, ...layers] = await Promise.all([$.settings.read({ key }),
    ...["policy", "flag", "user", "project", "local"].map(source => $.settings.read({ key, source }))]);
  // A merged restriction can come from the host or a plugin. An accepting merge
  // must not mask a stricter project/local layer or any malformed file value.
  const allows = v => v === undefined || v === "accept";
  if (layers.some(v => !allows(v) && v !== "hold" && v !== "refuse")) return false;
  return allows(merged) && allows(layers.slice(0, 3).find(v => v !== undefined)) && layers.slice(3).every(allows);
}

async function callInbox($, run, args) {
  const reply = await $.mcp.call(run.server, "claude_mod_inbox", {
    session_id: run.sessionId, instance: run.instance, ...args
  });
  if (reply.isError) throw new Error("Claude bridge inbox unavailable");
  // Some Claude versions expose only MCP text content to mods.
  return reply.structuredContent ?? JSON.parse(reply.content.find(part => part.type === "text").text);
}

async function closeInbox($, run) {
  if (!run?.server) return;
  const closing = callInbox($, run, { action: "close" });
  run.server = null;
  try { await closing; } catch { /* The owning MCP server also expires inactive receivers. */ }
}

async function receive($, run, state) {
  if (state.submitting || run.stopped) return 500;
  if (!await permitsInbox($) || run.stopped) {
    await closeInbox($, run);
    return RETRY_MS;
  }
  if (!run.server) {
    const connection = await $.mcp.connect("bridge-claude-codex");
    if (!connection.isConnected || run.stopped) return RETRY_MS;
    run.server = connection.server;
  }
  if (await $.session.id() !== run.sessionId || run.stopped) return RETRY_MS;
  const item = await callInbox($, run, { action: "take" });
  if (!item.id) return 500;
  if (typeof item.text !== "string" || !item.text) throw new Error("Invalid bridge inbox item");
  if (!await permitsInbox($) || await $.session.id() !== run.sessionId || run.stopped) {
    if (run.server) await callInbox($, run, { action: "settle", id: item.id, accepted: false });
    await closeInbox($, run);
    return RETRY_MS;
  }
  // Omitting asUser preserves plugin attribution. Only the engine's explicit
  // drop proves non-delivery. A rejected promise leaves the claim uncertain.
  state.submitting = run;
  let result;
  try { result = await $.prompt.submit({ text: item.text }); }
  finally { state.submitting = null; }
  const entered = typeof result?.text === "string" && result.drop === undefined;
  const dropped = typeof result?.drop === "string" && result.text === undefined;
  if (!entered && !dropped) throw new Error("Unconfirmed bridge submission");
  if (run.server) await callInbox($, run, { action: "settle", id: item.id, accepted: entered });
  return 100;
}

function schedule($, run, state, delay) {
  if (run.stopped) return;
  run.timer = $.clock.after(delay, async () => {
    let wait = RETRY_MS;
    try { wait = await receive($, run, state); }
    catch { await closeInbox($, run); } // Disconnect unknown claims without a negative receipt or replay.
    schedule($, run, state, wait);
  });
}

function stop($, run) {
  run.stopped = true;
  run.timer?.cancel();
  void closeInbox($, run); // Best effort: never delay a chat change on an MCP call.
}

async function activate($, state) {
  const generation = ++state.generation;
  const sessionId = await $.session.id();
  if (state.generation !== generation || state.current?.sessionId === sessionId) return;
  if (state.current) stop($, state.current);
  const run = { sessionId, instance: crypto.randomUUID(), server: null, stopped: false, timer: null };
  state.current = run;
  schedule($, run, state, 1);
}

export function register(on, { receiveCodexMessages = true } = {}) {
  if (receiveCodexMessages !== true) return;
  const state = { current: null, submitting: null, generation: 0, interactive: false };
  // Claude stamps the origin; do not interpose on a human's or another plugin's prompt.
  on("prompt.submit", { origin: { kind: "plugin", name: "bridge-claude-codex" } }, async ($, event, next) => {
    const run = state.submitting;
    if (!run || !await permitsInbox($) || await $.session.id() !== run.sessionId || run.stopped || state.submitting !== run) {
      return { drop: "Bridge receiver is inactive or inbound messages are restricted." };
    }
    return next(event);
  }).catch(($, event, next) => next.called ? next(event) : { drop: "Bridge receiver could not verify inbound policy." });
  on("session.start", async ($, event, next) => {
    const result = await next(event);
    state.interactive = event.isInteractive || ["desktop", "vscode"].includes(event.surface) ||
      ["claude-desktop", "claude-desktop-3p", "claude-vscode"].includes(await $.env.get("CLAUDE_CODE_ENTRYPOINT"));
    if (state.interactive) await activate($, state);
    return result;
  });
  on("session.attach", async ($, event, next) => {
    const result = await next(event);
    if (["desktop", "vscode"].includes(event.surface)) {
      state.interactive = true;
      await activate($, state);
    }
    return result;
  });
  on("session.load", async ($, event, next) => {
    const result = await next(event);
    // A /clear or /resume can bind a new session in the same process.
    if (state.interactive) await activate($, state);
    return result;
  });
  on("session.end", async ($, event, next) => {
    const run = state.current;
    if (!run || run.sessionId === event.sessionId) {
      state.generation++;
      state.current = null;
      if (run) stop($, run);
    }
    return next(event);
  });
}
