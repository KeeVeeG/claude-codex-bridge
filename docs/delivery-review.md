# Working-chat delivery review

Candidate on `dev`. Runtime commit `219f944`, based on `v1.2.0`. Review the diff from that tag. The package version remains 1.2.0 during review.

## What changed and why

The sender should submit once to the chosen chat, whether it is idle or working. On macOS, 1.2.0 filtered out active Codex chats and refused their messages before reaching Codex. [PR #10](https://github.com/KeeVeeG/claude-codex-bridge/pull/10) identified the gap and demonstrated delivery into an active turn. This candidate applies the rule to ordinary sends on existing Windows and macOS routes, including replies and manual panel messages. An additional sender-selected delivery mode or turn ID would make callers responsible for the recipient's scheduling.

| Recipient | Implementation |
| --- | --- |
| Codex app-server, Windows daemon or macOS SSH | One native `turn/start` on the loaded thread can start a turn or add input to the current one. This removes the race between finding an active turn and sending to it. Only a definitive review/compaction refusal permits submitting to the same server's native queue. A lost or malformed receipt remains uncertain. See `submitAppServerInput` in `lib/codex-daemon.mjs` and its SSH caller. |
| Codex Desktop app-tools or standalone Windows terminal | The Desktop tool receives the addressed prompt directly, including the manual panel's separate copy. The standalone terminal retains its native queue. A tool call follows the client's API scheduling semantics. The Desktop composer's keyboard preference applies inside the composer. |
| Interactive Claude mod or native Claude inbox | The mod retains its attributed prompt submission and checks the receiving session and inbound policy before submitting. Overlapping senders now wait for admission in arrival order, with the body still at the sender until its turn. The native inbox envelope leaves priority to Claude's own default. See `lib/claude-mod-inbox.mjs`, `lib/claude-sessions.mjs`, and `hooks/receive.js`. |

## What to verify

- On the candidate commit, check the two macOS integration jobs in **Native bridge tests**. One exercises Codex 0.166.0 over loopback SSH, including active discovery and host-key rejection. The other delivers to the native Unix inbox of Claude Code 2.1.335 using the public bridge tool and fixture sender metadata. Both use temporary profiles and local model stand-ins, send to idle and working recipients, and check same-ID replay. The remaining jobs run the package and regression suites on Windows and macOS across Node 20, 22, 24 and 26. [Workflow](../.github/workflows/test.yml)
- In the isolated Windows checks, Codex 0.155.0-alpha.16.3, 0.166.0 and 0.171.0-alpha.13.2 accepted normal follow-ups in the original turn. During review and context compaction each queued the follow-up and dispatched it once the operation finished. Codex's upstream tests cover turn submission and queue dispatch. [Turn submission](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/app-server/tests/suite/v2/turn_start.rs#L654) · [Queue dispatch](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/app-server/tests/suite/v2/thread_queue.rs#L864)
- Review interruption boundaries in `test/codex-ssh.test.mjs`, `test/transport-outcomes.test.mjs` and `test/claude-mod-inbox.test.mjs`: lost receipts, explicit queue refusal, concurrent sends and cancellation before admission. A receiver that cannot accept **or** queue the message must return a truthful outcome. A repeat with a submitted or uncertain ID must never produce a second write.
- The hosted Mac covers OS processes, sockets and transport. A signed-in macOS Desktop UI and its visible conversation history still require a human or an installed-app smoke test. Existing Linux/WSL and routing support boundaries are listed in the [README](../README.md#requirements).
