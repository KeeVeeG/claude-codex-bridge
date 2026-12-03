# Security

## macOS outbound SSH route

The optional macOS route uses an operator-selected SSH config alias and Codex's app-server protocol. It retains strict host-key verification and batch authentication, turns SSH connection sharing off, and never reads SSH credentials itself. On macOS without a configured alias the bridge refuses Codex discovery, sends and the Codex doctor checks (`setup_incomplete`) rather than using a local route. The configured alias pins discovery and delivery to that server: `auto` and `ssh` use it, while `desktop` and `terminal` are rejected. Failure never falls back to a local endpoint, including a local conversation with the same ID. The bridge preserves verified Claude caller identity and its existing per-sender delivery ledger.

Only already-loaded idle threads are eligible. The bridge does not call `thread/resume`, create threads, start servers, change permissions, or retry a submitted turn. A lost reply or cancellation after transmitting a turn is recorded as uncertain and must be reconciled before a new submission. The merged macOS implementation has not yet received a new live smoke test.

## Native caller and recipient identity

Claude sessions must have a live registered process and inbox. Windows checks the native process creation identity; macOS checks process-start output from `ps` with UTC and C locale settings. The bridge caches no OS confirmation: every call asks the OS again for its caller and its recipient, on Windows through one long-lived helper process. A check that cannot finish is retried within the call's time limit and then refused as unverified, never read as a changed or exited process. Caller registration and inbox credentials are checked each time. The recipient's registration and process identity are checked at resolution and again immediately before the transport write; the native protocol cannot prevent a conversation switch after that final check. Unverifiable identities are refused. Unix endpoints must be exact absolute normalized paths of at most 103 UTF-8 bytes. Linux end-to-end delivery is unsupported and sends fail closed until its native process-identity contract is established.

**Use bridge receiver for Codex messages** is on by default. It trusts the plugin to submit a prompt in an eligible local chat, not as the user and with no change to tool permissions. Immediately before submitting, the receiver checks the active conversation and the inbound settings Claude exposes. An applicable `hold` or `refuse`, a malformed value or a failed read blocks submission. Claude does not run a mod's own hooks on the prompt that mod submits, so this is the last check. The prompt then starts a turn, or enters a running turn at its next step; there is no recall after submission.

Turn the receiver off for Claude's native inbound decision on every message. The native peer envelope retains `from-mode="bypass"` for compatibility with issue #1; with `crossSessionInbound` unset, Claude can hold a message when permission-mode classes differ. A plugin submission is a separate trust decision, not a native peer approval. Claude accepts the receiver switch at user or managed scope. [Claude plugin settings](https://code.claude.com/docs/en/settings-reference#pluginconfigs)

Both routes trust software running as the same OS user and the plugins installed in the receiving chat. The receiver verifies the Claude parent and conversation. Host call metadata distinguishes a plugin call from a model tool call but does not authenticate **which** plugin called. By contrast, the prompt's engine-stamped origin identifies the submitting plugin, not the Codex sender.

Bridge delivery records contain plaintext. Keep their shared state directory private to the current OS user. On Windows, check inherited access as well as the root's own ACL; the bridge does not change it. See [local storage and Windows permissions](docs/PRIVACY.md#local-records).

Installer settings and catalog backups can contain private data from other applications; protect them independently of the state directory. See [Installer backups](docs/PRIVACY.md#installer-backups).

Please report a vulnerability through [GitHub private vulnerability reporting](https://github.com/KeeVeeG/claude-codex-bridge/security/advisories/new). Include the affected version, operating system and application versions, transport, a minimal reproduction, and the expected impact. Do not attach raw host MCP cache or debug logs, settings, or backups to a public issue. [Redact private fields](docs/PRIVACY.md#credentials-and-diagnostics) from excerpts.

For installation and usage problems that do not expose sensitive data, [open a public issue](https://github.com/KeeVeeG/claude-codex-bridge/issues/new).
