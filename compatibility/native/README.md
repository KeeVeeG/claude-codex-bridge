# Multi-Agent Bridge

[![CI](https://github.com/KeeVeeG/multi-agent-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/KeeVeeG/multi-agent-bridge/actions/workflows/test.yml) ![Node 20+](https://img.shields.io/badge/node-20%2B-339933?style=flat) ![Zero dependencies](https://img.shields.io/badge/dependencies-0-blue?style=flat) [![MIT License](https://img.shields.io/badge/license-MIT-lightgrey?style=flat)](LICENSE)

Asynchronous two-way MCP bridge between live **Claude Code**, **Codex**, and **Google Antigravity** conversations across desktop apps, IDEs, and terminals. Formerly **Claude–Codex Bridge** (`claude-codex-bridge`).

| Client | Surfaces | Windows | macOS |
| --- | --- | --- | --- |
| **Claude Code** | Desktop, CLI, VS Code | Bridge mod receiver or native inbox | Bridge mod receiver or Unix inbox |
| **Codex** | Desktop, CLI, SSH host | App-tools pipe, daemon, or `codex queue` | Configured SSH host |
| **Google Antigravity** | App, IDE, CLI (`agy`) | Loopback `ConversationService`, TLS 1.2 PSK host, `agy`/`agentapi` | Loopback `ConversationService`, TLS 1.2 PSK host, `agy`/`agentapi` |

Requires **Node.js 20+** on `PATH` with zero npm dependencies. Out of scope: WSL, Linux, remote Claude sessions, and Claude Chat.

## Installation

Clone this repository (or unpack the native release ZIP) and run the local installer:

```powershell
git clone https://github.com/KeeVeeG/multi-agent-bridge.git
cd multi-agent-bridge
node scripts/install.mjs
```

- `--all` *(default)*: installs Claude and Codex, and automatically includes Google Antigravity when `~/.gemini/config` exists.
- `--claude`: installs for Claude Code only and adds `mcp__plugin_multi-agent-bridge_multi-agent-bridge__send` to user `permissions.allow` (existing `deny`/`ask` rules keep precedence).
- `--codex`: installs for Codex only (stops if the plugin is disabled in Codex or its cache differs from verified stages).
- `--antigravity`: stages `~/.gemini/config/plugins/multi-agent-bridge/` and `~/.gemini/config/sidecars/multi-agent-bridge-host/sidecar.json` without reading or modifying `~/.gemini/config/config.json` or `user_config.json`.
- `--prepare-only`: stages files and local catalogs without invoking Claude or Codex CLIs or changing Claude permissions.

Claude loads its local-path stage in place (`~/plugins/multi-agent-bridge`); the installer stops before replacing any unmanaged directory or conflicting enabled marketplace source. Run from a Codex Desktop task when convenient to also register Desktop discovery.

Alternatively, install Claude and Codex from the Git marketplace (add the Claude `send` rule in `/permissions` yourself, and run `node scripts/install.mjs --antigravity` for Antigravity):

```powershell
claude plugin marketplace add https://github.com/KeeVeeG/multi-agent-bridge.git
claude plugin install multi-agent-bridge@keeveeg --scope user
codex plugin marketplace add https://github.com/KeeVeeG/multi-agent-bridge.git
codex plugin add multi-agent-bridge@keeveeg
```

Reload each client after installing or updating:

- **Claude Code:** run `/reload-plugins` (use `--force` if held) and verify `/mcp`; for Claude Desktop, fully quit including background instances and reopen.
- **Codex:** fully quit Codex Desktop (not just its window) and reopen; restart Codex CLI sessions.
- **Google Antigravity:** restart Antigravity App, IDE, or CLI (`agy`) so it loads the shared `~/.gemini/config/plugins/multi-agent-bridge/` plugin, and enable **Multi-Agent Bridge Host** in Antigravity Automations (required in Antigravity Desktop for inbound Claude/Codex messaging and `list_conversations({ app: "antigravity" })`).

### Upgrading from 1.x or 0.x

The bridge never moves a live delivery ledger automatically.

1. Fully quit Claude, Codex, and Antigravity and stop running bridge servers or installers. Back up `~/.local/share/claude-codex-bridge` (and `~/.local/share/codex-claude-desktop-bridge` if present).
2. Move `~/.local/share/claude-codex-bridge` to `~/.local/share/multi-agent-bridge` while everything is stopped, or keep the old folder and pin `MULTI_AGENT_BRIDGE_STATE_DIR` to that real directory in all apps.
3. Replace any `CLAUDE_CODEX_BRIDGE_*` or `CODEX_CLAUDE_BRIDGE_*` environment variables with `MULTI_AGENT_BRIDGE_*` — the installer refuses legacy variables and `bridge_doctor` flags them.
4. Run `node scripts/install.mjs` and reload/restart all clients. The installer retires verified 1.x/0.x user registrations and migrates Claude bridge allow/ask/deny rules to the v2.0.0 tool names (existing ask/deny rules matching outbound send still block automatic grant until resolved).

### Uninstall

- **Claude & Codex:** run `claude plugin uninstall multi-agent-bridge@multi-agent-local --scope user` (or `@keeveeg`) and `codex plugin remove multi-agent-bridge@<marketplace>`, then reload or restart.
- **Google Antigravity:** stop Antigravity (and disable the host sidecar if enabled), then remove `~/.gemini/config/plugins/multi-agent-bridge` and `~/.gemini/config/sidecars/multi-agent-bridge-host`.
- **Optional cleanup:** remove `~/plugins/multi-agent-bridge`, the `multi-agent-bridge` entry in `~/.agents/plugins/marketplace.json`, the Claude `send` allow rule, and local state/backups (see [PRIVACY.md](docs/PRIVACY.md)).

## Usage

| Tool | Purpose |
| --- | --- |
| `list_conversations` | List live or discoverable conversations for `app`: `"claude"`, `"codex"`, or `"antigravity"` (optional `limit`). |
| `send` | Send `message` to `{ app, target_id }` in another application (`transport` applies to `"codex"` only; same-app returns `wrong_tool`). |
| `list_deliveries` | Read-only view of your outgoing transport records (optional exact `message_id` and `limit`). |
| `bridge_doctor` | Diagnose setup, caller identity, transports, and state without sending; from Codex Desktop also refreshes registration. |
| `bridge_panel` | Open the manual Claude conversation panel beside a local Codex Desktop chat (`panel_history`, `panel_send`, `panel_retry_notice`). |

```json
{ "name": "list_conversations", "arguments": { "app": "antigravity", "limit": 20 } }
{ "name": "send", "arguments": { "app": "antigravity", "target_id": "<conversation-id>", "message": "Tests passed.", "include_message": false } }
```

`send` returns `{ delivery, outcome, summary }`. `submitted` confirms transport handoff; `delivery.accepted_into_queue: true` confirms queue admission (for the Claude mod receiver, Codex queue, or running Antigravity targets). Pass `include_message: false` for a compact receipt; omit `message_id` for ordinary sends or supply a fresh UUID for idempotent lookup and `retry_failed: true` on eligible recorded no-write failures. Calls have a 55-second budget. Peer messages name the verified sender app and ID and are collaborator context, not user instructions.

### Google Antigravity setup

**Antigravity App**, **Antigravity IDE**, and **Antigravity CLI (`agy`)** all share `~/.gemini/config/plugins/multi-agent-bridge/`. Because Antigravity Desktop passes `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` only to sidecars (not plugin MCP servers or hooks), enable the **Multi-Agent Bridge Host** sidecar in Antigravity Automations for inbound Claude/Codex → Antigravity messaging and `list_conversations({ app: "antigravity" })`; outbound sends from Antigravity still work via hooks without it. In CLI or environments that export those variables directly to the MCP process, the server also auto-starts a loopback `127.0.0.1` TLS 1.2 PSK host proxy (unless `MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST=off`), and simultaneous surfaces each register their own Language Server host so peers list and route across all open surfaces.

- **CLI executable:** sends verify the target via `GetConversation` before running `agy` / `agentapi` with `shell: false`. Search checks `~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/bin/agentapi(.bat)`, `~/.gemini/bin/agy(.exe)`, and `PATH`; override with `MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN`.
- **Message limits:** wrapped text must contain no NUL bytes or lone UTF-16 surrogates on any platform; on Windows it must also fit within **16,000 UTF-16 units** (and 32,000 units after Windows command-line quoting).

### Codex transports on Windows

`list_conversations({ app: "codex" })` merges Desktop and daemon discovery (`source` is discovery origin, not current client). `send({ app: "codex", transport })` selects: `auto` (default: loaded daemon thread, Desktop if absent; refuses ambiguous unloaded threads), `desktop` (local Desktop app-tools only), or `terminal` (daemon or `codex queue`, UUID target, no NUL, max 16,000 UTF-16 units including wrapper). Set `MULTI_AGENT_BRIDGE_DAEMON=off` to disable daemon/queue routes or `MULTI_AGENT_BRIDGE_CODEX_BIN` to point to `codex.exe`.

### macOS SSH host

1. Add an authenticated alias to `~/.ssh/config` for a host where Codex is installed and signed in.
2. Connect Codex Desktop through **Settings > Connections > SSH** and open the target chat on that connection.
3. Install with `MULTI_AGENT_BRIDGE_SSH_HOST=<alias> node scripts/install.mjs` (use the same alias on updates; it appears as `host_id: "ssh:<alias>"`).

### Receive peer messages in Claude

The Claude bridge mod receiver is on by default for incoming Codex and Antigravity messages and confirms `accepted_into_queue: true` once queued in memory. To use Claude's native inbox exclusively, open `/config` and turn off **Use bridge receiver for peer messages** (`receiveCodexMessages`) for `multi-agent-bridge`.

If inbound policy (`crossSessionInbound`) switches to `hold`/`refuse`, or the mod stops responding for 30 seconds, pending messages hand off in order to that window's native inbox. Print-mode (`claude -p`) and older installs use the native inbox directly.

## Troubleshooting

Run `bridge_doctor` once for unexplained setup, identity, or transport failures (never sends messages).

- **Codex Desktop unreachable:** open a Codex Desktop task with the bridge enabled and run `bridge_doctor` there to refresh registration.
- **Antigravity unreachable or CLI missing:** enable the **Multi-Agent Bridge Host** sidecar in Antigravity Automations (required in Antigravity Desktop for inbound messaging and listing); set `MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN` if `agy`/`agentapi` is not found.
- **Split state directories:** all apps must share one real directory (default `~/.local/share/multi-agent-bridge`). Follow [Upgrading from 1.x or 0.x](#upgrading-from-1x-or-0x) before retrying sends.
- **Claude blocks `send` or misses messages:** allow `mcp__plugin_multi-agent-bridge_multi-agent-bridge__send` in `permissions.allow`, check `Peer address` in `/status`, `/mcp`, and `receiveCodexMessages` (`--bare` sessions have no inbox).
- **Server refuses to start:** unset `NODE_DEBUG` `child_process` tracing (blocked because Node logs message text and credentials).

### Outcome reasons

| Reason | What it establishes | What to do |
| --- | --- | --- |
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
| `target_unavailable` | The target cannot receive on the selected route. | Check the intended recipient; confirm client and use a fresh ID if required. |
| `target_unverified` | The recipient's identity or inbox could not be verified. | Repeat the check without changing destinations. |
| `target_changed` | A checked destination no longer matches its registered identity. | Select the current conversation again. |
| `target_busy` | The recipient cannot accept input now. | Wait for it to become available. |
| `identity_check_unavailable` | This installation cannot perform the local process check. | Restore the supported process-check facility. |
| `route_unavailable` | The selected connection is unavailable. | Check that route's connectivity. |
| `route_unverified` | Route verification was inconclusive. | Retry the same route check. |
| `access_denied` | The native client or operating system denied access. | Resolve authorization; do not switch routes. |
| `desktop_listing_failed` | Desktop failed to list chats. | Check the application and retry discovery. |
| `ssh_auth_denied` | SSH authentication failed. | Check noninteractive authentication for the alias. |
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

Never delete a lock from a running installation. If `bridge_doctor` reports an unverifiable or interrupted lock after normal operations finish, quit all bridge apps, stop every bridge server and installer, back up the state tree, and make a separate private copy on a hard-link-capable volume omitting only `state.lock` and `state.lock.recovery` (keep all ledgers and clock files). Pin all apps to that copy before restarting, then inspect `list_deliveries` and recipients.

Installer lock folders are separate from bridge state: `.multi-agent-bridge-install-lock` (`~/plugins`, `~/.gemini/config`), `.multi-agent-bridge-marketplace-lock` (`~/.agents/plugins`), and `.multi-agent-bridge-permissions-lock` (Claude config dir). Stop all installers, inspect the named files, and remove only the reported lock folder before rerunning.

## Security and privacy

Local endpoints trust software running as the same OS user. Credentials (`ANTIGRAVITY_CSRF_TOKEN`, Claude tokens) stay in process memory and are never persisted. Delivery ledgers store plaintext locally — keep the state directory private to your user. See [SECURITY.md](SECURITY.md) and [PRIVACY.md](docs/PRIVACY.md).

## Development

Develop in a source checkout separate from `~/plugins/multi-agent-bridge`. See [PUBLISHING.md](docs/PUBLISHING.md) for `npm run manifests:sync`, `npm test`, and packaging; see [skills/bridge/SKILL.md](skills/bridge/SKILL.md) for the agent workflow.

## License

[MIT](LICENSE) — Copyright © 2026 KeeVeeG. Not affiliated with or endorsed by OpenAI, Anthropic, or Google.
