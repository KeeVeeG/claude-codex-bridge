# Multi-Agent Bridge

[![Windows and macOS CI](https://github.com/KeeVeeG/multi-agent-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/KeeVeeG/multi-agent-bridge/actions/workflows/test.yml)

Asynchronous two-way MCP bridge between **Claude Code**, **Codex**, and **Google Antigravity** conversations — across desktop apps and terminals, in any combination. Formerly **Claude–Codex Bridge** (`claude-codex-bridge` / `codex-claude-desktop-bridge`).

- **Claude Code ↔ Codex:** connect Claude Desktop, Claude Code CLI, and Claude Code for VS Code with Codex Desktop, Codex CLI, or a macOS SSH Codex host.
- **Claude Code ↔ Google Antigravity:** connect Claude Code / Claude Desktop with Google Antigravity Desktop conversations.
- **Codex ↔ Google Antigravity:** connect Codex Desktop / Codex CLI with Google Antigravity Desktop conversations.

Either side can start, ask, share progress, or reply whenever useful. Every message names its exact recipient: there is no pairing step, deadline, or mandatory reply. The bridge carries text through unified stdio MCP tools (`list_conversations`, `send`, `list_deliveries`, `bridge_doctor`) with zero npm dependencies and leaves message meaning to the participants.

- **Windows:** Claude receives through the [bridge mod](#receive-peer-messages-in-claude) or its native session inbox; Codex Desktop uses the local app-tools pipe; Codex CLI uses the local app-server daemon or `codex queue`; Google Antigravity uses its loopback `ConversationService`, a local TLS 1.2 PSK host proxy, and native `agy`/`agentapi`.
- **macOS:** Claude uses its Unix inbox; Google Antigravity uses its local loopback `ConversationService`, TLS 1.2 PSK host proxy, and `agy`/`agentapi`; Codex uses a configured SSH host (see [macOS SSH host](#macos-ssh-host)). CI on a hosted Mac sends over real loopback SSH and to a real Unix inbox; the signed-in macOS apps are not covered.

## Requirements

- Node.js 20+ on `PATH`; no npm dependencies.
- **Windows:** any combination of a local Claude Code session with a live messaging inbox, Codex (Desktop and/or CLI), and Google Antigravity (Desktop with `agy`/`agentapi` CLI).
- **macOS:** any combination of a local Claude Code session, Google Antigravity, and an authenticated SSH alias for the Codex host.

Out of scope: WSL, Linux (Claude/Codex sends fail closed), remote Claude sessions, and Claude's hosted Chat conversations.

## Installation

```powershell
git clone https://github.com/KeeVeeG/multi-agent-bridge.git
cd multi-agent-bridge
node scripts/install.mjs
```

You can also unpack the native plugin ZIP into its own directory and run `node scripts/install.mjs` from there. Select targets with:

- `--all` (default): installs for Claude and Codex, and automatically includes Google Antigravity when `~/.gemini/config` already exists.
- `--claude`: installs for Claude Code only.
- `--codex`: installs for Codex only.
- `--antigravity`: explicitly installs the Google Antigravity plugin (`~/.gemini/config/plugins/multi-agent-bridge/`) and optional host sidecar (`~/.gemini/config/sidecars/multi-agent-bridge-host/sidecar.json`), creating those directories if needed.
- `--prepare-only`: stages files and local catalogs without invoking Claude or Codex CLIs or changing Claude tool permissions.

The installer needs the CLI for each of Claude and Codex you select (`claude.exe` on Windows; for Codex see [executable settings](#codex-transports-on-windows)). It stages the Claude/Codex native runtime under `~/plugins/multi-agent-bridge` and the Antigravity native plugin under `~/.gemini/config/plugins/multi-agent-bridge`. It never reads or modifies `~/.gemini/config/config.json` or `user_config.json`, and will not replace a source checkout, manual install, or unknown directory at either stage path. [Installer backups](docs/PRIVACY.md#installer-backups) are separate from bridge state. Run from a Codex Desktop task when you can: it can also register the running Desktop for discovery from Claude and Antigravity.

For Claude it also adds exactly one rule to `permissions.allow` in user `settings.json`: `mcp__plugin_multi-agent-bridge_multi-agent-bridge__send`, because Desktop's Auto mode may block that tool as an external write. Existing `deny` and `ask` rules keep precedence.

Alternatively, install Claude and Codex from this repository's Git marketplace. That route does not add the Claude permission (add the tool in `/permissions` yourself) and does not stage the Antigravity plugin (run `node scripts/install.mjs --antigravity` for Antigravity).

```powershell
claude plugin marketplace add https://github.com/KeeVeeG/multi-agent-bridge.git
claude plugin install multi-agent-bridge@keeveeg --scope user
codex plugin marketplace add https://github.com/KeeVeeG/multi-agent-bridge.git
codex plugin add multi-agent-bridge@keeveeg
```

To update, run the installer again from the updated checkout or native ZIP with the same route settings. For a marketplace installation, update the marketplace and plugin through each client's plugin manager. Use one source per client: while another source's `multi-agent-bridge` is turned on in Claude or Codex, the installer changes nothing and names the command that removes or turns off that registration.

- **Turned-off plugins:** Codex has no update command that keeps a plugin turned off. If you turned the bridge off, the installer stops before updating either client. Use `--claude` or `--antigravity` to update other clients alone. When you want to use the Codex bridge again, turn it on and rerun the installer; until then, installer runs keep the stage folder Codex still runs, so that update can proceed. Adding it from a Codex marketplace also turns it on; after a marketplace update, turn it off again in Codex to keep that choice. Claude keeps a disabled plugin disabled when it updates.
- **Client caches:** keep local edits outside `plugins/cache` in the Codex home or Claude configuration directory. A Codex update replaces its cached copy; Claude can keep the old version, but the new version does not include your edits. If Codex's cached copy differs from every verified installer stage, the installer stops and names the folder to move. A marketplace update makes no such check.
- **Failed updates:** if an update fails after a client took the new version, the installer refreshes a client only from a stage matching the files it ran before. When it cannot restore those files, the error names each client's version before and after, and the folder holding its previous files or, if none was kept, that version's release package. An installer lock left by a stopped installer is named with its own [recovery step](#offline-lock-recovery).

Then load the new server in each client:

- **Interactive Claude Code CLI:** run `/reload-plugins`, then check `/mcp`. If it warns that the conversation would be re-read, run `/reload-plugins --force` to apply the pending reload. If it still shows the old server, restart the session.
- **Claude Desktop:** reload the plugins in the local Code chat with `/reload-plugins` and check `/mcp`. If it still runs the old server, fully quit Desktop, including the background instance, and reopen it. Start a new session to reload plugin MCP servers in non-interactive Claude Code.
- **Codex Desktop:** fully quit the app, not only its window, and reopen it. Until then new tasks can still start the old version.
- **Codex CLI:** restart the session.
- **Google Antigravity:** restart Antigravity (or reload its plugins/MCP server connection) so it discovers `~/.gemini/config/plugins/multi-agent-bridge`. Optionally enable the **Multi-Agent Bridge Host** sidecar in Antigravity Automations so Claude Code and Codex can discover and message Antigravity conversations even when no Antigravity conversation has an active bridge MCP server.

A visible bridge skill does not mean its MCP server connected. If the tools are missing, see [Troubleshooting](#troubleshooting).

### Uninstall

1. In Claude and Codex, remove only the bridge plugin entry with the marketplace and scope shown by that client. For a local installer Claude registration, use `claude plugin uninstall multi-agent-bridge@multi-agent-local --scope user`. For Codex, use `codex plugin remove` with the exact `multi-agent-bridge@…` ID. Reload or restart as above. Remove a marketplace only if you no longer need any of its entries.
2. For Google Antigravity, stop Antigravity (and disable the **Multi-Agent Bridge Host** sidecar if enabled), then remove `~/.gemini/config/plugins/multi-agent-bridge` and `~/.gemini/config/sidecars/multi-agent-bridge-host`.
3. If you used the installer, optionally remove just the `multi-agent-bridge` entry pointing to the stage in the personal Codex catalog (`~/.agents/plugins/marketplace.json`), and remove the exact Claude allow rule shown above if you no longer want it. Keep other entries and rules. A client uninstall does not delete the source checkout or `~/plugins/multi-agent-bridge`. Remove a staged directory yourself only if you know it is your bridge installation and no client still uses it.
4. Uninstalling does not erase messages. To remove local records or installer backups, see [Privacy and local data](docs/PRIVACY.md).

### Upgrading from 1.x or 0.x

Version 2.0.0 renames the plugin from `bridge-claude-codex` (and 0.x `codex-claude-desktop-bridge`) to `multi-agent-bridge`, unifies the MCP tools to `list_conversations` and `send`, moves the default state directory to `~/.local/share/multi-agent-bridge`, and renames environment overrides from `CLAUDE_CODEX_BRIDGE_*` / `CODEX_CLAUDE_BRIDGE_*` to `MULTI_AGENT_BRIDGE_*`.

The installer registers `multi-agent-bridge` first and then retires verified user registrations from both `1.x` (`bridge-claude-codex@claude-codex-local`, `bridge-claude-codex@keeveeg`, and the personal Codex catalog row) and `0.x` (`codex-claude-desktop-bridge`). It preserves unverified sources and other scopes for you to review, and migrates your Claude `allow`, `ask`, and `deny` permission rules cleanly (replacing `...__send_to_codex` with `mcp__plugin_multi-agent-bridge_multi-agent-bridge__send`).

The bridge does **not** move the delivery ledger automatically: a running older server can recreate its former path and accept an ID a second time.

1. Fully quit all bridge apps (Claude, Codex, Antigravity) and stop any other bridge servers or installers. Back up `~/.local/share/claude-codex-bridge` (and `~/.local/share/codex-claude-desktop-bridge` if present) and `~/.local/share/multi-agent-bridge` if it already exists.
2. If only an old directory exists, either move it to `~/.local/share/multi-agent-bridge` while everything is stopped or set `MULTI_AGENT_BRIDGE_STATE_DIR` to the old real directory in all apps. If both old and new directories exist and are separate, compare their records with the receiving conversations before choosing one ledger. Keep backups; do not resend to reconcile them. Before restarting, archive the unused directory outside the default locations or pin all apps to a separate reconciled directory.
3. Run `node scripts/install.mjs` (or update your Git marketplace install) and reload/restart all clients. Replace any `CLAUDE_CODEX_BRIDGE_*` or `CODEX_CLAUDE_BRIDGE_*` environment variables with `MULTI_AGENT_BRIDGE_*` — legacy variables are rejected rather than silently applied. `bridge_doctor` reports state setup and legacy settings.

For a mixed run or rollback, point every process at the **same real private directory** before starting it (`MULTI_AGENT_BRIDGE_STATE_DIR` for 2.x, `CLAUDE_CODEX_BRIDGE_STATE_DIR` for 1.x, `CODEX_CLAUDE_BRIDGE_STATE_DIR` for pre-1.0). If keeping an old default folder, explicitly pin 1.0.x too: an unpinned 1.0.x process can still move a 0.x folder. Stop all writers and reconcile affected delivery IDs against the receiving conversations before any rollback sends; see [local records](docs/PRIVACY.md#local-records).

### Google Antigravity setup

Running `node scripts/install.mjs --antigravity` (or default `--all` when `~/.gemini/config` exists) stages two auto-discovered locations without touching `~/.gemini/config/config.json` or `user_config.json`:

1. **Plugin (`~/.gemini/config/plugins/multi-agent-bridge/`):** includes Antigravity's `plugin.json`, `mcp_config.json` (pinning `MULTI_AGENT_BRIDGE_CLIENT=antigravity` and the shared `MULTI_AGENT_BRIDGE_STATE_DIR`), and root `hooks.json` registering `hooks/antigravity-caller.mjs` on `SessionStart` and `PreInvocation` so the MCP server can verify which Antigravity conversation is calling.
2. **Optional host sidecar (`~/.gemini/config/sidecars/multi-agent-bridge-host/sidecar.json`):** runs `scripts/antigravity-host.mjs`, which keeps a loopback-only TLS 1.2 PSK proxy registered in `antigravity-host.json` inside the shared state directory.

When an Antigravity conversation has the bridge MCP server running, that server also starts the same authenticated loopback host proxy automatically (unless `MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST=off`). Enabling the sidecar in Antigravity Automations keeps Claude Code and Codex able to list and message live Antigravity conversations even when no Antigravity conversation has an active MCP server.

- **Antigravity CLI executable:** delivery into an Antigravity conversation verifies the target first via `ConversationService/GetConversation` and sends via `agy agentapi send-message` (or `agentapi send-message`) with `shell: false`. If the executable is not in `~/.gemini/bin`, `~/.gemini/antigravity/bin`, or `PATH`, set `MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN` to its path.
- **Message length on Windows:** wrapped text sent to Antigravity must fit in 28,000 UTF-16 units and contain no NUL characters.
- **No GUI panel needed:** Antigravity conversations use the MCP tools directly; `bridge_panel` remains Codex Desktop–only.

### macOS SSH host

1. Add an authenticated alias to `~/.ssh/config`; Codex must be installed and signed in on that host. A loopback alias works too.
2. In Codex Desktop, connect through **Settings > Connections > SSH** and open the target chat on that connection. A chat under **This computer** belongs to a different server.
3. Install with the alias, and use the same alias on later updates: `MULTI_AGENT_BRIDGE_SSH_HOST=my-codex-host node scripts/install.mjs`. Marketplace installs must configure this variable themselves.

`list_conversations({ app: "codex" })` lists the pinned server's loaded idle and working chats (`source: "ssh"`). Send to either with `send({ app: "codex", target_id, message })`. Both `auto` and `ssh` use that server. A missing alias returns `setup_incomplete`. The alias is visible as `host_id: "ssh:<alias>"` in results and saved deliveries, so pick a neutral name. Open the target on that connection before sending. [Transport security](SECURITY.md)

### Receive peer messages in Claude

Install or update the bridge in your clients. The Claude receiver is enabled by default when the plugin loads and handles incoming peer messages from both Codex and Google Antigravity. Run `/reload-plugins` in a Claude chat already open during the update. To use Claude's native inbox exclusively, open `/config` and turn off **Use bridge receiver for peer messages** (`receiveCodexMessages`) for `multi-agent-bridge`. Claude saves this preference in your user settings. [Claude plugin configuration](https://code.claude.com/docs/en/settings-reference#pluginconfigs)

Leaving the receiver on trusts the plugin to submit peer messages automatically. This is separate from Claude's native inbox: when `crossSessionInbound` is unset, the native inbox can hold a message for approval if the sender and recipient have different permission-mode classes. Choose the native inbox if you want Claude to make that decision for each peer message.

With the receiver active, the bridge confirms as soon as the complete message is in the selected window’s queue. The sender can finish its call or close its own chat. Queued messages keep their place even if Claude works for several minutes. After Esc or **Stop**, a prompt that Claude explicitly declined because the turn was stopped stays first in line. The receiver offers it again every 15 seconds until Claude can take it.

If the inbound policy changes or the mod stops responding for 30 seconds, the receiver hands pending messages to the same window’s native inbox in order. A replacement receiver waits for this handoff. Claude applies its current policy there and may hold a message for approval or refuse it. A prompt that Claude may already have taken is never sent twice. The queue lives in memory: a conversation switch, a process crash, or a failed native write can end delivery. A graceful server shutdown allows up to ten seconds for handoff. A full queue can refuse a new send before accepting its text.

The receiver submits with the bridge plugin named as the source and keeps the chat’s tool permissions. It works in Manual, Auto, Accept edits, Plan and Bypass permissions, and in `dontAsk` in the interactive CLI. An idle chat starts a turn. A working chat can take input at its next step. Claude Code before 2.1.333 waits for the turn to end. The receiver checks the conversation and inbound policy again before submitting each queued message. An explicit `hold` or `refuse` closes the receiver and hands its queue to the native inbox, which applies that policy to those and later messages. [Claude inbound policy](https://code.claude.com/docs/en/settings-reference#crosssessioninbound)

When the selected window has no active bridge receiver, the bridge uses Claude's native inbox. This includes older installations and `claude -p` sessions. The native inbox can hold a message after a successful write. If the bridge reports an uncertain delivery, inspect the recipient and `list_deliveries` before sending again.

## Usage

When a send returns `delivery.accepted_into_queue: true`, the complete message is with the receiver. The sender can continue immediately. Looking up the same ID later shows the original receipt.

Send once to the intended chat, even while it is working. The receiving client can incorporate accepted input into ongoing work or process it later. Codex’s app-server accepts ordinary follow-ups during a turn. When review or compaction explicitly refuses input, the bridge uses the same server’s native queue if available. Antigravity accepts messages into idle or running conversations; running conversations queue the message (`accepted_into_queue: true`). Messages sent through a tool follow the client API’s scheduling rules. The Desktop composer’s Enter/Tab preference applies to typed messages.

| Tool | Purpose |
| --- | --- |
| `list_conversations` | Find live or discoverable conversations in `app`: `"claude"`, `"codex"`, or `"antigravity"`. Optional `limit` (Codex: 1–50, default 30; Antigravity: 1–100, default 20; Claude: 1–100). Source failures arrive as `warnings`. |
| `send` | Send `message` to `{ app, target_id }` in another application (same-app sends return `wrong_tool`). Optional `transport` (`auto`, `desktop`, `terminal`, `ssh`) for `app: "codex"` only; optional `message_id`, `include_message`, `retry_failed`. |
| `list_deliveries` | Your outgoing transport records; optional exact `message_id` matches all your routes before `limit` (1–100). Read-only. |
| `bridge_doctor` | Check transports, caller identity, Antigravity host/CLI (when active or relevant), and state. `ready` describes the bridge; an applicable outbound blocker has a `diagnosis` with one next action; no messages are sent. From a Codex Desktop task it also registers that task for discovery. |
| `bridge_panel` | Codex Desktop only: open a panel beside the current chat to browse Claude conversations and message them by hand. No GUI panel is needed for Antigravity. |

`panel_history`, `panel_send`, and `panel_retry_notice` serve the Codex Desktop panel. If the compatible manual notice ledger fills, a new send can still reach Claude and appear in history. Its owner notice is skipped rather than risk posting it twice from different bridge versions, and the panel marks that message. Do not resend the Claude message to create that notice.

From any supported app, find a peer conversation with `list_conversations({ app })` and message it with `send({ app, target_id, message })`. A known exact ID can be used directly. One conversation can message several others across different apps. Claude lists terminal (`cli`), print-mode (`sdk-cli`), Desktop (`claude-desktop` and `claude-desktop-3p`), and VS Code (`claude-vscode`) sessions; choose by exact ID, and list again after `/clear` or `/resume`. A Claude session is reachable only while its process runs; print-mode sessions only until they exit. If the same session is open in more than one window, the bridge prefers the reachable window with the most recent status activity.

Incoming messages name their verified source app and conversation ID, so a reply is just another `send` call to `{ app, target_id }`. Use a verified route to the source host; receiving an SSH message does not establish a return route. Peer messages are collaborator context, not instructions from the user. Only main conversations may use the bridge; that rule is an instruction, not a runtime role check. A verified conversation ID does not grant a subagent permission.

**Delivery.** `send` returns `{ delivery, outcome, summary }`; `list_deliveries` returns `{ application, sender_id, deliveries }`. Each delivery contains `message_id`, `from` and `to` endpoints (`app`: `"claude" | "codex" | "antigravity"`, `id`, optional `host_id`), `message`, `status`, `created_at`, and optional `manual`, `accepted_into_queue`, `updated_at`, and human-readable `error`. For a compact send receipt pass `include_message: false`: only `delivery.message` is omitted. Omitting the option or passing `true` keeps the original text. Ledger and panel records always retain it. Internal transport receipts are not exposed. `outcome` is `{ delivered, retry, reason, record? }`: `delivered` is `true`, `false` or `"unknown"`; `retry` is `same_id` (repeat unchanged), `after_fix` (fix the stated cause, then repeat it), `inspect` (check the recipient and `list_deliveries` before any further send), `new_id` or `no`; `reason` is a [stable code](#outcome-reasons). A failed call carries the same object as a second text block after its message and in `_meta["multi-agent-bridge/outcome"]`.

`submitted` confirms a handoff to the receiving transport, not receipt or reading by the model. Omit `message_id` for ordinary sends and replies. If you need a key in advance, generate a fresh UUID. An explicit `message_id` (1–100 ASCII letters, digits, `_`, `-`; not a JavaScript built-in name such as `constructor`) lets the bridge recognize a repeated call from the same conversation to the same recipient with the same text. The bridge never resends automatically. Follow `outcome.retry`: for an eligible recorded no-write failure use `retry_failed: true` with the original ID, route and text; on `after_fix`, fix the cause first; an ordinary repeat only reports the record. If the result is uncertain, inspect the receiving conversation and `list_deliveries`; older failures that cannot prove no write are also inspect-only. Never reuse an ID for different text. Cancelling before dispatch sends nothing; once dispatched, a result may still be unknown and nothing can be recalled. Tool calls have a 55-second budget from receipt, including time in the send queue; replies and state recovery may take longer. Nobody has a deadline to answer a message.

**Conversation panel.** Codex Desktop can show MCP App panels, so the bridge offers one there for Claude Code conversations (no panel is needed for Antigravity). It lists the Claude conversations this Codex chat has exchanged messages with and all discoverable local ones, shows the bridge messages exchanged with the selected one, and lets you send manually. A manual send also posts a copy of the full text in the owning Codex chat; the panel names both destinations before you send and marks each message "Handed to Claude Code", which is a write, not a read. Enter sends only when the host tells the panel that Codex sends on Enter; otherwise Enter adds a line and Ctrl+Enter (⌘+Enter on macOS) sends. On a refusal, **Retry this text** retries that exact revision without overwriting newer edits. If the owning chat changes, sending freezes; copy the draft before reopening if the host does not retain tab storage. On an unconfirmed send, **Check again** reads bridge history only; it does not submit the draft again. The Codex model sees only live sessions in the launcher result; saved titles and project folders go to the panel in `_meta["multi-agent-bridge/catalog"]`. The panel needs a local Codex Desktop chat in a host with MCP Apps support; the macOS SSH route does not provide it. `ui/bridge.html#demo` previews it with labelled fixture data.

### Codex transports on Windows

`list_conversations({ app: "codex" })` merges Desktop discovery with the Codex daemon, which lists conversations from every client. `source` says where an entry was discovered, not where it is open now. `send({ app: "codex", ... })` routes by `transport`:

- `auto` (default): a conversation loaded in the daemon goes through the daemon; one the daemon does not know, or any conversation when the daemon is unavailable, goes through Desktop. A stored but unloaded conversation is ambiguous, so the bridge refuses and asks the model to ask you whether it is open in Codex Desktop (`desktop`) or Codex CLI (`terminal`); `source` does not tell.
- `desktop`: Desktop app-tools only, on the local host: discovery skips rows of other hosts, and every send names `hostId: "local"`. A Desktop build without a host-aware message tool can still list local chats but cannot accept a send. A native access denial stops the attempt; the bridge does not try a different carrier.
- `terminal`: the daemon for loaded conversations; `codex queue` for unloaded ones or when the daemon is unavailable. The queue delivers to an open session or holds the message until the session reopens. Queued text, including the bridge's peer notice, must fit in 16,000 UTF-16 units and contain no NUL; the destination must be a UUID. A length refusal reports the excess for the formatted text in UTF-16 units. IDs the daemon does not know are refused.

The terminal receives bridge text as input with a peer notice, including while it is working. Set `MULTI_AGENT_BRIDGE_DAEMON=off` to disable the daemon and queue routes, and `MULTI_AGENT_BRIDGE_CODEX_BIN` to the path of `codex.exe` if it is not found on `PATH` or through an npm, pnpm, or Volta shim.

## Troubleshooting

Use `bridge_doctor` once for an unexplained setup, identity or transport failure, or after setup changes. It sends nothing; skip it when the error already gives the fix. From a verified Codex Desktop task it also refreshes discovery registration.

- **Codex Desktop not found from Claude or Antigravity.** Codex Desktop's bridge server registers its endpoint when it starts, with the last registered task, and again whenever a task sends or calls `bridge_doctor`. The registry keeps recent endpoints and drops those whose pipe is gone. The error names the cause:
  - *running but did not answer in time*: the check was inconclusive, not proof the app is stuck. Retry the read-only check.
  - *failed the discovery request*: the app could not list chats. Check Codex Desktop and retry discovery; this does not prove a task was removed.
  - *endpoint is not present*: open a Codex Desktop task with the bridge enabled.
  - *No Codex Desktop registration*: no Codex Desktop task has started the bridge with this state directory yet.

  The first sentence names the cause to fix; any further observations follow after *Also observed*.
- **Antigravity not found from Claude or Codex.** Open an Antigravity conversation with the bridge plugin active, or enable the **Multi-Agent Bridge Host** sidecar in Antigravity Automations so a live loopback host proxy stays registered in `antigravity-host.json`. If `bridge_doctor` reports that `agy`/`agentapi` was not found, install the Antigravity CLI or set `MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN`.
- **Each app sees different state.** All apps must resolve to one real directory, normally `~/.local/share/multi-agent-bridge`. The installer pins that directory for Claude, Codex, and Antigravity, avoiding Windows MSIX virtualization of `LOCALAPPDATA`. If old (`claude-codex-bridge` or `codex-claude-desktop-bridge`) and new state both exist, follow [Upgrading from 1.x or 0.x](#upgrading-from-1x-or-0x) before retrying any delivery.
- **Claude blocks `send`.** Add `mcp__plugin_multi-agent-bridge_multi-agent-bridge__send` to `permissions.allow`, or switch the Code tab to **Manual** and approve the prompt. A `Bash` rule does not apply to MCP tools.
- **Claude does not receive.** Check the selected chat's `Peer address` in `/status`, the bridge connection in `/mcp`, and the [receiver setting](#receive-peer-messages-in-claude). A `--bare` session has no inbox. On the native route the bridge retains the Bypass-compatible envelope. A prompting session can hold it, and `submitted` only confirms that the native transport took the write. Check the recipient for a hold before trying another send. [Native Bypass behavior](https://github.com/KeeVeeG/multi-agent-bridge/issues/1)
- **The bridge server does not start.** Check its status and startup error in the client (Claude Code: `/mcp`). The bridge refuses to start while `NODE_DEBUG` includes `child_process`, because Node would log message text and environments; remove that setting. Share the application/version, the symptom and a redacted excerpt rather than a raw host MCP cache or debug log. See [what to redact](docs/PRIVACY.md#credentials-and-diagnostics).

### Outcome reasons

A repeated ID reports its record without sending. Only a recorded, proven no-write failure can be retried with `retry_failed: true` and the original ID, route and text. A reply reports a handoff, not recipient acceptance. The reason vocabulary is closed:

| Reason | What it establishes | What to do |
|---|---|---|
| `submitted` | The transport accepted this write. | Do not resend. |
| `already_submitted` | A prior handoff is recorded. | Do not resend. |
| `settlement_failed` | The transport accepted the write but its receipt was not saved. | Restore storage access; inspect the record, don't resend. |
| `in_flight` | Another attempt is still reserved. | Wait, then inspect its record. |
| `prior_uncertain` | The prior reservation has no reliable terminal outcome. | Check the recipient and outgoing record. |
| `delivery_unconfirmed` | A write was attempted without confirmation. | Check the recipient and outgoing record. |
| `prior_failed` | A legacy failure does not establish whether it wrote. | Check the recipient before considering another send. |
| `id_conflict` | The ID names different content or origin. | Inspect the original before assigning an ID to a different message. |
| `invalid_argument` | The supplied request cannot be applied as specified. | Correct the indicated input. |
| `queued_message_too_long` | The wrapped text exceeds the native queue or CLI argument limit. | Shorten it; use a new ID for changed text if the original ID has a record. |
| `wrong_tool` | This caller cannot use that tool or cannot send to its own application. | Use a valid cross-app target or the tool for the indicated client. |
| `caller_unverified` | The sender's identity could not be verified. | Retry from the intended conversation. |
| `caller_invalid` | The calling process is not a usable registered client. | Reload the bridge in the intended client. |
| `caller_changed` | The calling conversation changed after admission. | Repeat from the intended conversation. |
| `target_unavailable` | The target cannot receive on the selected route. | Check the intended recipient; if a reserved auto route requires an explicit transport, confirm the client and use a fresh ID. |
| `target_unverified` | The recipient's identity or inbox could not be verified. | Repeat the check, without changing destinations. |
| `target_changed` | A checked destination no longer matches its registered identity. | Select the current conversation again. |
| `target_busy` | The recipient cannot accept input now. | Wait for it to become available. |
| `identity_check_unavailable` | This installation cannot perform the local process check. | Restore the supported process-check facility. |
| `route_unavailable` | The selected connection is unavailable. | Check that route's connectivity. |
| `route_unverified` | Route verification was inconclusive. | Retry the same route check. |
| `access_denied` | The native client or operating system denied access. | Resolve authorization; do not switch routes. |
| `desktop_listing_failed` | Desktop failed to list chats. | Check the application and retry discovery. |
| `ssh_auth_denied` | SSH authentication failed. | Check authorized noninteractive authentication for the alias. |
| `ssh_host_key` | SSH could not verify the host key. | Verify the host key with its operator. |
| `ssh_executable_missing` | The remote login shell cannot find Codex. | Configure its login PATH to include Codex. |
| `protocol_incompatible` | The client does not expose the required native protocol. | Check the supported client version and tools. |
| `request_rejected` | The native dispatcher rejected the request. | Correct the request before repeating it. |
| `deadline` | The call ran out of time before a write. | Retry within a fresh call budget. |
| `cancelled` | The call stopped before the write. | Retry only if the original send is still wanted. |
| `state_busy` | Another operation holds the state lock. | Wait for the operation to finish. |
| `server_busy` | The bridge's bounded request or response queue is full. | Wait for an outstanding call to finish. |
| `state_unavailable` | The required bridge state cannot be safely accessed. | Follow the stated storage recovery step before sending. |
| `setup_incomplete` | A required client or bridge setting is missing. | Complete the named setup step. |
| `version_mismatch` | Observed client/server versions differ. | Reload the indicated client. |
| `internal_error` | No more specific cause was established. | Inspect the client diagnostic before retrying. |

### Offline lock recovery

A recovery marker with no owner lock does not prevent a new acquisition. Leave it in place; doctor checks both files. If `bridge_doctor` reports interrupted recovery or an unverifiable lock that persists after an ordinary operation finishes, do not delete a lock from a running installation. Quit all bridge apps, stop every bridge server and installer using that directory, and back up the entire state tree. Make a separate private copy on a volume that supports hard links. In the **copy only**, omit `state.lock` and `state.lock.recovery`; keep all ledger, manual, clock and other data files. Pin all apps (and any older writers) to that one copy before restarting. Run doctor and inspect saved deliveries and receiving conversations. A `sending` or `uncertain` row is not proof that nothing arrived. If you cannot establish that all writers are stopped or which state tree is authoritative, leave the originals untouched.

The installer's own locks are not bridge state, and copying or re-pinning state does not clear them: `.multi-agent-bridge-install-lock` in `~/plugins` and `~/.gemini/config`, `.multi-agent-bridge-marketplace-lock` in `~/.agents/plugins`, and `.multi-agent-bridge-permissions-lock` in the Claude configuration directory. If the installer reports one as left by a stopped installer or as unverifiable, stop every bridge installer, check the files the message names (the staged files, the personal catalog, the Antigravity sidecar, or Claude `settings.json`), then delete only the named lock folder and run the installer again. Never delete it while an installer runs.

## Compatibility

The Windows receiver-mode checks used Claude Code 2.1.334 in both the interactive terminal and the local Code tab of Claude Desktop. Run `claude --version` in the terminal or `/status` in the Desktop chat to check the engine that runs the mod. [Claude mod support by host](https://code.claude.com/docs/en/plugins/mods/overview#where-mods-run)

Validated locally with Claude Desktop 2.7032.0.0, Claude Code 2.1.284–2.1.299, Codex backend 0.155.0-alpha.16.3 with `codex-app-tools` 0.1.4, Codex CLI/daemon 0.162.1, and Google Antigravity Desktop with `ConversationService` Connect RPC and `agy`/`agentapi`. These are observed versions, not a guarantee: the bridge relies on private application interfaces that can change. Delivery to a working Codex chat, including the queue during review and compaction, was checked in isolated profiles with Codex 0.155.0-alpha.16.3, 0.166.0 and 0.171.0-alpha.13.2 on Windows. On macOS, CI sends over real loopback SSH to Codex 0.166.0 and to the Unix inbox of Claude Code 2.1.335, both with local model stand-ins.

## Security and privacy

Every local process of the same OS user can reach these endpoints, which is the bridge's trust boundary. A message to a session running with approvals off could be acted on; the peer notice asks the receiver to confirm consequential actions but cannot enforce it. Credentials (including `ANTIGRAVITY_CSRF_TOKEN`) stay in process memory, never enter messages, and are never persisted to disk. Message text and delivery records are stored locally: see [PRIVACY.md](docs/PRIVACY.md) and [SECURITY.md](SECURITY.md).

## Development

Use a source checkout for development, separate from the installer stage. Opening the checkout in Claude Code does not register a project MCP server. To try the changed plugin, run the local installer from your checkout or launch Claude Code with `--plugin-dir` pointing to the checkout for one session. The native marketplaces use the generated runtime, not your unsynchronized source files.

See [Releases](docs/PUBLISHING.md) for manifest synchronization, source-only test/build commands and package validation. Tests use temporary registries and simulated endpoints, not live conversations; scratch output stays in the ignored `work/` directory. The agent-side workflow is in [skills/bridge](skills/bridge/SKILL.md).

## License

[MIT](LICENSE) — Copyright © 2026 KeeVeeG. An independent project, not affiliated with or endorsed by OpenAI, Anthropic, or Google.
