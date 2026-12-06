# Security

## Google Antigravity route

Google Antigravity integration communicates strictly over local loopback interfaces and never transmits credentials over the network or persists Antigravity secrets to disk:

- **Loopback-only Language Server RPC:** `ANTIGRAVITY_LS_ADDRESS` must validate as a loopback `host:port` (`localhost`, `127.0.0.1`, or `[::1]`). Non-loopback hosts, URLs, whitespace, and control characters are rejected before any HTTP request is created. Connect RPC requests go only to `/product.v1.ConversationService/{ListConversations,GetConversation}`.
- **Memory-only CSRF token:** `ANTIGRAVITY_CSRF_TOKEN` and `ANTIGRAVITY_LS_ADDRESS` are held strictly in process memory inside Antigravity's bridge MCP server or optional host sidecar. They are never written to `antigravity-host.json`, delivery ledgers, manifests, installer outputs, or diagnostic logs.
- **Authenticated loopback TLS 1.2 PSK host proxy:** When Claude Code or Codex accesses Antigravity, requests go to an ephemeral HTTPS server bound to `127.0.0.1` using TLS 1.2 with `PSK-AES128-GCM-SHA256`, session tickets disabled (`SSL_OP_NO_TICKET`), a fresh per-process 128-bit random PSK, and a UUID generation header (`X-Bridge-Generation`). Mutating `/send` bodies are transmitted only after TLS-PSK handshake completion (`secureConnect`) so handshake failures remain provably pre-write.
- **Mandatory pre-write conversation verification:** Because `agy agentapi send-message` can exit `0` even for a non-existent conversation ID, the bridge always calls `ConversationService/GetConversation` immediately before dispatching a send and rejects missing or archived targets before invoking the CLI.
- **Shell-free native CLI execution:** `agy` / `agentapi` is always invoked with `shell: false`. On Windows, an `agentapi.bat` shim is conservatively parsed to resolve a single native `.exe` target and fails closed if any shell metacharacters, unknown variables, or multi-command lines are present.
- **No `config.json` mutation:** The local installer stages Antigravity's auto-discovered plugin (`~/.gemini/config/plugins/multi-agent-bridge/`) and optional sidecar (`~/.gemini/config/sidecars/multi-agent-bridge-host/sidecar.json`) without ever reading or modifying `~/.gemini/config/config.json` or `user_config.json`.

## macOS outbound SSH route

The optional macOS Codex route uses an operator-selected SSH config alias (`MULTI_AGENT_BRIDGE_SSH_HOST`) and Codex's app-server protocol. It retains strict host-key verification and batch authentication, turns SSH connection sharing off, and never reads SSH credentials itself. On macOS without a configured alias the bridge refuses Codex discovery, sends and the Codex doctor checks (`setup_incomplete`) rather than using a local route. The configured alias pins Codex discovery and delivery to that server: `auto` and `ssh` use it, while `desktop` and `terminal` are rejected. Failure never falls back to a local endpoint, including a local conversation with the same ID. The bridge preserves verified Claude and Antigravity caller identities and per-sender delivery ledgers.

The target thread must already be loaded on the configured host. Idle and working threads use the same `send` tool. The bridge does not call `thread/resume`, create threads, start servers, change permissions, or retry a submitted message. A lost reply or cancellation after transmission is recorded as uncertain and must be reconciled before a new submission.

## Native caller and recipient identity

Claude sessions must have a live registered process and inbox. Windows checks the native process creation identity; macOS checks process-start output from `ps` with UTC and C locale settings. The bridge caches no OS confirmation: every call asks the OS again for its caller and its recipient, on Windows through one long-lived helper process. A check that cannot finish is retried within the call's time limit and then refused as unverified, never read as a changed or exited process. Caller registration and inbox credentials are checked each time. The recipient's registration and process identity are checked at resolution and again immediately before the transport write; the native protocol cannot prevent a conversation switch after that final check. Unverifiable identities are refused. Unix endpoints must be exact absolute normalized paths of at most 103 UTF-8 bytes. Linux end-to-end Claude/Codex delivery is unsupported and sends fail closed until its native process-identity contract is established.

Antigravity callers are identified per call via MCP metadata, short-lived correlation records written by `hooks/antigravity-caller.mjs` (using SHA-256 hashes of arguments rather than raw argument text), or explicit `ANTIGRAVITY_CONVERSATION_ID`, and verified against `GetConversation` before outbound sends when a live host is reachable. Ambiguous concurrent Antigravity callers fail closed (`caller_unverified`).

**Use bridge receiver for peer messages** (`receiveCodexMessages`) is on by default in Claude Code. It trusts the plugin to submit a peer prompt from Codex or Antigravity in an eligible local chat, not as the user and with no change to tool permissions. Immediately before submitting, the receiver checks the active conversation and the inbound settings Claude exposes. An applicable `hold` or `refuse`, a malformed value or a failed read blocks submission. Claude does not run a mod's own hooks on the prompt that mod submits, so this is the last check. The prompt then starts a turn, or enters a running turn at its next step; there is no recall after submission.

Turn the receiver off for Claude's native inbound decision on every message. The native peer envelope retains `from-mode="bypass"` for compatibility with issue #1; with `crossSessionInbound` unset, Claude can hold a message when permission-mode classes differ. A plugin submission is a separate trust decision, not a native peer approval. Claude accepts the receiver switch at user or managed scope. [Claude plugin settings](https://code.claude.com/docs/en/settings-reference#pluginconfigs)

All routes trust software running as the same OS user and the plugins installed in the receiving chat. The Claude receiver verifies the Claude parent and conversation. Host call metadata distinguishes a plugin call from a model tool call but does not authenticate **which** plugin called. By contrast, the prompt's engine-stamped origin identifies the submitting plugin, not the peer sender.

Bridge delivery records contain plaintext. Keep their shared state directory private to the current OS user. On Windows, check inherited access as well as the root's own ACL; the bridge does not change it. See [local storage and Windows permissions](docs/PRIVACY.md#local-records).

Installer settings and catalog backups can contain private data from other applications; protect them independently of the state directory. See [Installer backups](docs/PRIVACY.md#installer-backups).

Please report a vulnerability through [GitHub private vulnerability reporting](https://github.com/KeeVeeG/multi-agent-bridge/security/advisories/new). Include the affected version, operating system and application versions, transport, a minimal reproduction, and the expected impact. Do not attach raw host MCP cache or debug logs, settings, or backups to a public issue. [Redact private fields](docs/PRIVACY.md#credentials-and-diagnostics) from excerpts.

For installation and usage problems that do not expose sensitive data, [open a public issue](https://github.com/KeeVeeG/multi-agent-bridge/issues/new).
