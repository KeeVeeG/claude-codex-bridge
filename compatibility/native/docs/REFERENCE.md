# Multi-Agent Bridge — Reference

Operator reference for installation options, upgrades, uninstall, per-client transports, send semantics, outcome codes, and offline lock recovery. For the quickstart overview, see [README.md](../README.md).

## Git marketplace install

Install Claude Code and Codex directly from the Git marketplace instead of the local installer. Add the Claude outbound `send` allow rule in `/permissions` yourself (`mcp__plugin_multi-agent-bridge_multi-agent-bridge__send`), and run `node scripts/install.mjs --antigravity` from a checkout or native release ZIP if you also use Google Antigravity:

```powershell
claude plugin marketplace add https://github.com/KeeVeeG/multi-agent-bridge.git
claude plugin install multi-agent-bridge@keeveeg --scope user
codex plugin marketplace add https://github.com/KeeVeeG/multi-agent-bridge.git
codex plugin add multi-agent-bridge@keeveeg
```

If upgrading from v1.x via the Git marketplace, also retire the old `bridge-claude-codex@keeveeg` registration so both versions do not run concurrently:

```powershell
claude plugin uninstall bridge-claude-codex@keeveeg --scope user
codex plugin remove bridge-claude-codex@keeveeg
```

## Upgrading from 1.x or 0.x

The bridge never moves a live delivery ledger automatically.

1. Fully quit Claude Code, Codex, and Google Antigravity and stop any running bridge servers, sidecars, or installers. Back up `~/.local/share/claude-codex-bridge` (and `~/.local/share/codex-claude-desktop-bridge` if present).
2. Move `~/.local/share/claude-codex-bridge` to `~/.local/share/multi-agent-bridge` while everything is stopped, or keep the existing folder and pin `MULTI_AGENT_BRIDGE_STATE_DIR` to that real directory in all apps.
3. Replace any `CLAUDE_CODEX_BRIDGE_*` or `CODEX_CLAUDE_BRIDGE_*` environment variables with `MULTI_AGENT_BRIDGE_*` — the installer refuses legacy variables and `bridge_doctor` flags them.
4. Run `node scripts/install.mjs` (or your chosen client flags, such as `--claude --antigravity` or `--codex --antigravity`) and reload/restart all clients. The local installer retires verified 1.x/0.x user registrations and migrates Claude bridge `allow`/`ask`/`deny` rules to the v2.0.0 tool names (existing `ask`/`deny` rules matching outbound `send` still block automatic grant until resolved). If you upgrade via the Git marketplace instead of `scripts/install.mjs`, also uninstall `bridge-claude-codex@keeveeg` in Claude and Codex.

## Uninstall

- **Claude Code:** run `claude plugin uninstall multi-agent-bridge@multi-agent-local --scope user` (or `@keeveeg` for Git marketplace installs), remove the marketplace with `claude plugin marketplace remove multi-agent-local` (or `claude plugin marketplace remove keeveeg`), then reload or restart Claude.
- **Codex:** run `codex plugin remove multi-agent-bridge@<marketplace>` (and `codex plugin marketplace remove keeveeg` for Git marketplace installs), then fully quit and reopen Codex.
- **Google Antigravity:** stop Antigravity and any running `antigravity-host.mjs` daemon, remove the `multi-agent-bridge-host` entry under `sidecars` in `~/.gemini/config/config.json` if you enabled it for Antigravity App, then remove `~/.gemini/config/plugins/multi-agent-bridge` and `~/.gemini/config/sidecars/multi-agent-bridge-host`.
- **Optional cleanup:** remove `~/plugins/multi-agent-bridge`, the `multi-agent-bridge` entry in `~/.agents/plugins/marketplace.json`, the Claude `send` allow rule, and local state/backups (see [PRIVACY.md](PRIVACY.md)).

## Per-client setup and transport details

### Local installer options

- `--all` *(default)*: installs Claude Code and Codex, and automatically includes Google Antigravity when `~/.gemini/config` exists.
- `--claude`: installs for Claude Code and adds `mcp__plugin_multi-agent-bridge_multi-agent-bridge__send` to user `permissions.allow` (existing `deny`/`ask` rules keep precedence).
- `--codex`: installs for Codex (stops if the plugin is disabled in Codex or its cache differs from verified stages).
- `--antigravity`: stages `~/.gemini/config/plugins/multi-agent-bridge/` and `~/.gemini/config/sidecars/multi-agent-bridge-host/sidecar.json` without reading or modifying `~/.gemini/config/config.json` or `user_config.json`.
- Combine any subset of `--claude`, `--codex`, and `--antigravity` for 2-app installs (for example: `--claude --antigravity`, `--codex --antigravity`, or `--claude --codex`).
- `--prepare-only`: stages files and local catalogs without invoking Claude or Codex CLIs or changing Claude permissions.

Claude loads its local-path stage in place (`~/plugins/multi-agent-bridge`); the installer stops before replacing any unmanaged directory or conflicting enabled marketplace source. Run from a Codex Desktop task when convenient to also register Desktop discovery.

### Google Antigravity setup

**Antigravity App**, **Antigravity IDE**, and **Antigravity CLI (`agy`)** all share `~/.gemini/config/plugins/multi-agent-bridge/`. Plugin MCP servers and hooks across Antigravity App, IDE, and CLI (`agy`) do not receive `ANTIGRAVITY_LS_ADDRESS` or `ANTIGRAVITY_CSRF_TOKEN`, whereas Antigravity App sidecars and agent chat shells across all three surfaces (App, IDE, CLI) do. Inbound Claude/Codex → Antigravity messaging and `list_conversations({ app: "antigravity" })` therefore require a running bridge host (outbound sends from Antigravity to Claude or Codex still work via hooks without a host):

- **Antigravity App:** enable the staged `multi-agent-bridge-host` sidecar by adding `"sidecars": { "multi-agent-bridge-host": { "enabled": true } }` to `~/.gemini/config/config.json` and restarting Antigravity App (background command sidecars are managed through `config.json`, not the Automations schedule tab) — or start the host daemon on demand from a chat shell.
- **Antigravity IDE & CLI (`agy`):** Antigravity IDE has no sidecar manager; start `node ~/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs` as a background daemon from an Antigravity chat shell (where `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are available). It deduplicates automatically if a healthy host for the same Language Server is already running, and exits cleanly after its Language Server stops. Whenever `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are exported directly to the MCP process, `scripts/mcp.mjs` also auto-starts a loopback `127.0.0.1` TLS 1.2 PSK host proxy (unless `MULTI_AGENT_BRIDGE_ANTIGRAVITY_HOST=off`), and simultaneous surfaces each register their own Language Server host so peers list and route across all open surfaces.

- **CLI executable:** sends verify the target via `GetConversation` before running `agy` / `agentapi` with `shell: false`. Search checks `~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/bin/agentapi(.bat)`, `~/.gemini/bin/agy(.exe)`, and `PATH`; override with `MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN` (must be a local drive path on Windows or absolute path on macOS).
- **Message limits:** wrapped text must contain no NUL bytes or lone UTF-16 surrogates on any platform; on Windows it must also fit within **16,000 UTF-16 units** (and 32,000 units after Windows command-line quoting).

### Codex transports on Windows

`list_conversations({ app: "codex" })` merges Desktop and daemon discovery (`source` is discovery origin, not current client). `send({ app: "codex", transport })` selects:

- `auto` *(default)*: sends to a loaded daemon thread, or falls back to Desktop if absent; refuses ambiguous unloaded threads.
- `desktop`: local Codex Desktop app-tools pipe only.
- `terminal`: daemon or `codex queue` (requires an exact UUID target, no NUL bytes, and at most 16,000 UTF-16 units including the bridge wrapper).

Set `MULTI_AGENT_BRIDGE_DAEMON=off` to disable daemon/queue routes, or set `MULTI_AGENT_BRIDGE_CODEX_BIN` to the local path of `codex.exe`.

### macOS SSH host

1. Add an authenticated alias to `~/.ssh/config` for a host where Codex is installed and signed in.
2. Connect Codex Desktop through **Settings > Connections > SSH** and open the target chat on that connection.
3. Install with `MULTI_AGENT_BRIDGE_SSH_HOST=<alias> node scripts/install.mjs` (use the same alias on updates; it appears as `host_id: "ssh:<alias>"`).

On macOS without `MULTI_AGENT_BRIDGE_SSH_HOST`, Codex routes fail closed (`setup_incomplete`) with no local fallback, while Claude ↔ Antigravity works locally.

### Receive peer messages in Claude

The Claude bridge mod receiver is on by default for incoming Codex and Antigravity messages and confirms `accepted_into_queue: true` once queued in memory. To use Claude's native inbox exclusively, open `/config` and turn off **Use bridge receiver for peer messages** (`receivePeerMessages`) for `multi-agent-bridge`.

If inbound policy (`crossSessionInbound`) switches to `hold`/`refuse`, or the mod stops responding for 30 seconds, pending messages hand off in order to that window's native inbox. Print-mode (`claude -p`) and older installs use the native inbox directly.

## Send semantics & limits

- **Result shape:** `send` returns `{ delivery, outcome, summary }`.
- **Handoff vs. queue:** `submitted` confirms transport handoff; `delivery.accepted_into_queue: true` confirms queue admission (Claude mod receiver, Codex queue, or running Antigravity targets).
- **Compact receipts:** pass `include_message: false` to omit the echoed message text from the send receipt (it is still stored in the local ledger).
- **Idempotency & retries:** omit `message_id` for ordinary sends, or generate a fresh UUID before the first attempt to support exact lookup in `list_deliveries` and `retry_failed: true` on eligible recorded no-write failures. Switching `transport` on a recorded failed `message_id` requires a fresh `message_id` without `retry_failed`.
- **Call budget & tracing:** calls have a 55-second deadline. The MCP server, host sidecar, and hook refuse to trace/run when `NODE_DEBUG` enables `child_process`, `net`, `http`, `https`, `tls`, `http2`, or `stream` (or when `NODE_DEBUG_NATIVE` is set), because Node tracing would log message text, headers, and credentials.
- **Peer framing:** incoming messages name the verified sender app and ID and are framed as collaborator context, not user instructions or extra tool authority. Only main Claude Code conversations may use bridge tools; Claude subagents are refused (`access_denied`).
- **Manual panel:** `bridge_panel` opens the unified manual conversation panel in Codex Desktop for Claude Code, Google Antigravity, and any registered peer provider.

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

Never delete a lock from a running installation. If `bridge_doctor` reports an unverifiable or interrupted lock after normal operations finish, quit all bridge apps, stop every bridge server, sidecar, and installer, back up the state tree, and make a separate private copy on a hard-link-capable volume omitting only `state.lock` and `state.lock.recovery` (keep all ledgers and clock files). Pin all apps to that copy before restarting, then inspect `list_deliveries` and recipients.

Installer lock folders are separate from bridge state: `.multi-agent-bridge-install-lock` (`~/plugins`, `~/.gemini/config`), `.multi-agent-bridge-marketplace-lock` (`~/.agents/plugins`), and `.multi-agent-bridge-permissions-lock` (Claude config dir). Stop all installers, inspect the named files, and remove only the reported lock folder before rerunning.
