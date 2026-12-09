import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Explicit discovery keeps scratch copies and release builds outside the suite.
// Pass concrete paths so Node 20 on Windows does not need shell glob expansion.
const root = fileURLToPath(new URL('../', import.meta.url));
const tests = fs.readdirSync(path.join(root, 'test'))
  .filter(name => name.endsWith('.test.mjs')).sort().map(name => path.join(root, 'test', name));
if (!tests.length) throw new Error('No tests found in test/.');
// The lock-recovery stress tests already run several child processes. Running
// every file concurrently can exhaust their bounded lock-acquisition deadline.
// Running inside a Claude Code, Codex, Antigravity, or OpenCode session must not lend its runtime identity to the fixtures.
const env = { ...process.env };
for (const name of Object.keys(env)) {
  const key = process.platform === 'win32' ? name.toUpperCase() : name;
  if (
    key.startsWith('MULTI_AGENT_BRIDGE_') ||
    key.startsWith('CLAUDE_CODEX_BRIDGE_') ||
    key.startsWith('CODEX_CLAUDE_BRIDGE_') ||
    key.startsWith('ANTIGRAVITY_') ||
    key.startsWith('OPENCODE_') ||
    key.startsWith('CLAUDE_CODE_MESSAGING_') ||
    key === 'CODEX_APP_TOOLS_PIPE_PATH' ||
    key === 'CODEX_THREAD_ID' ||
    key === 'XDG_CONFIG_HOME' ||
    key === 'XDG_STATE_HOME'
  ) {
    delete env[name];
  }
}
env.MULTI_AGENT_BRIDGE_DAEMON = 'off';
const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...tests], { cwd: root, stdio: 'inherit', windowsHide: true, env });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
