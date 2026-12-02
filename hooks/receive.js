// Claude supplies the validated userConfig values at activation and reloads the
// module when they change. Project settings cannot enable this option.
const RETRY_MS = 15_000;

async function permitsInbox($) {
  const values = await Promise.all(["policy", "flag", "user", "project", "local"].map(
    source => $.settings.read({ key: "crossSessionInbound", source })
  ));
  // Malformed values hold messages even under a higher-precedence accept.
  if (values.some(v => v !== undefined && !["accept", "hold", "refuse"].includes(v))) return false;
  const trusted = values.slice(0, 3).find(v => v !== undefined);
  return (trusted === undefined || trusted === "accept") &&
    values.slice(3).every(v => v === undefined || v === "accept");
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
  try { await callInbox($, run, { action: "close" }); }
  catch { /* The owning MCP server also expires inactive receivers. */ }
  run.server = null;
}

async function receive($, run) {
  if (!await permitsInbox($)) {
    await closeInbox($, run);
    return RETRY_MS;
  }
  if (!run.server) {
    const connection = await $.mcp.connect("bridge-claude-codex");
    if (!connection.isConnected) return RETRY_MS;
    run.server = connection.server;
  }
  if (run.stopped || await $.session.id() !== run.sessionId) return RETRY_MS;
  const item = await callInbox($, run, { action: "take" });
  if (!item.id) return 500;
  if (typeof item.text !== "string" || !item.text) throw new Error("Invalid bridge inbox item");
  if (!await permitsInbox($) || await $.session.id() !== run.sessionId || run.stopped) {
    await callInbox($, run, { action: "settle", id: item.id, accepted: false });
    await closeInbox($, run);
    return RETRY_MS;
  }
  // Omitting asUser preserves plugin attribution. Only the engine's explicit
  // drop proves non-delivery. A rejected promise leaves the claim uncertain.
  const result = await $.prompt.submit({ text: item.text });
  if (typeof result?.drop === "string" || typeof result?.text === "string") {
    await callInbox($, run, { action: "settle", id: item.id, accepted: typeof result.drop !== "string" });
  }
  return 100;
}

function schedule($, run, delay) {
  if (run.stopped) return;
  run.timer = $.clock.after(delay, async () => {
    let wait = RETRY_MS;
    try { wait = await receive($, run); }
    catch { run.server = null; }
    schedule($, run, wait);
  });
}

async function activate($, state) {
  const sessionId = await $.session.id();
  if (state.current?.sessionId === sessionId) return;
  if (state.current) {
    state.current.stopped = true;
    state.current.timer?.cancel();
  }
  const run = { sessionId, instance: crypto.randomUUID(), server: null, stopped: false, timer: null };
  state.current = run;
  schedule($, run, 1);
}

export function register(on, { receiveCodexMessages = true } = {}) {
  if (receiveCodexMessages !== true) return;
  const state = { current: null, interactive: false };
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
    if (run?.sessionId === event.sessionId) {
      state.current = null;
      run.stopped = true;
      run.timer?.cancel();
      await closeInbox($, run);
    }
    return next(event);
  });
}
