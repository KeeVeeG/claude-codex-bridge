# GitHub Repository Metadata (v2.0.0)

Ready-to-paste repository settings to apply **manually** after renaming `KeeVeeG/claude-codex-bridge` to `KeeVeeG/multi-agent-bridge` and publishing `v2.0.0`. Do not run automatically during development or CI.

## Recommended repository name

`multi-agent-bridge`

(GitHub automatically redirects git clones and web URLs from `KeeVeeG/claude-codex-bridge` to `KeeVeeG/multi-agent-bridge` as long as no new repository takes the old name.)

## About description

Copy into GitHub **About → Description** (163 characters, well under GitHub's 350-character limit):

```text
Two-way MCP bridge between Claude Code, Codex, and Google Antigravity conversations (desktop apps & terminals). Formerly claude-codex-bridge. Zero npm dependencies.
```

## Website

```text
https://github.com/KeeVeeG/multi-agent-bridge#readme
```

## Topics (16 of 20 maximum)

Retains all 7 original topics (`ai-agents`, `claude-code`, `claude-desktop`, `codex`, `mcp`, `plugin`, `windows`) and adds high-intent discovery terms for 2-app and 3-app queries:

```text
ai-agents, claude-code, claude-desktop, codex, codex-desktop, antigravity, google-antigravity, claude-codex-bridge, multi-agent, agent-bridge, mcp, mcp-server, plugin, windows, macos, developer-tools
```

## Manual post-rename CLI command

Run **after** renaming the GitHub repository to `KeeVeeG/multi-agent-bridge`:

```powershell
gh repo edit KeeVeeG/multi-agent-bridge `
  --description "Two-way MCP bridge between Claude Code, Codex, and Google Antigravity conversations (desktop apps & terminals). Formerly claude-codex-bridge. Zero npm dependencies." `
  --homepage "https://github.com/KeeVeeG/multi-agent-bridge#readme" `
  --add-topic ai-agents `
  --add-topic claude-code `
  --add-topic claude-desktop `
  --add-topic codex `
  --add-topic codex-desktop `
  --add-topic antigravity `
  --add-topic google-antigravity `
  --add-topic claude-codex-bridge `
  --add-topic multi-agent `
  --add-topic agent-bridge `
  --add-topic mcp `
  --add-topic mcp-server `
  --add-topic plugin `
  --add-topic windows `
  --add-topic macos `
  --add-topic developer-tools
```
