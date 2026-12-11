import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { antigravityOverviewReadme, main, PLUGIN_NAME, prepareInstallation } from '../scripts/install.mjs';
import { antigravityPluginFiles, antigravitySidecarConfig } from '../scripts/manifests.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workDir = path.join(repoRoot, 'work');

function installerFixture(t) {
  fs.mkdirSync(workDir, { recursive: true });
  const homeDir = fs.mkdtempSync(path.join(workDir, 'ag-installer-'));
  t.after(() => {
    const resolved = fs.realpathSync(homeDir);
    const relative = path.relative(fs.realpathSync(workDir), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.ok(path.basename(resolved).startsWith('ag-installer-'));
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { homeDir };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function probeMcpStartup(command, args, { cwd, env }) {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  return await new Promise((resolve, reject) => {
    let buffer = '';
    let stderr = '';
    let initialize = null;
    let tools = null;
    let settled = false;
    const timer = setTimeout(() => finish(new Error(`Staged MCP startup timed out: ${stderr}`)), 15_000);

    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        child.kill();
        reject(error);
      } else {
        resolve({ initialize, tools });
      }
    }

    function send(message) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16_000); });
    child.on('error', finish);
    child.stdin.on('error', finish);
    child.once('spawn', () => send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'antigravity', version: '1.0.0' } },
    }));
    child.stdout.on('data', chunk => {
      buffer += chunk;
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { finish(new Error('Staged MCP stdout was not valid JSON.')); return; }
        if (msg.error) { finish(new Error(`Staged MCP protocol error: ${JSON.stringify(msg.error)}`)); return; }
        if (msg.id === 1) {
          initialize = msg.result;
          send({ method: 'notifications/initialized', params: {} });
          send({ id: 2, method: 'tools/list', params: {} });
        } else if (msg.id === 2) {
          tools = msg.result?.tools;
          child.stdin.end();
        }
      }
    });
    child.once('close', code => {
      if (code !== 0) finish(new Error(`Staged MCP exited with ${code}: ${stderr}`));
      else if (!initialize || !Array.isArray(tools)) finish(new Error(`Staged MCP exited without tools/list: ${stderr}`));
      else finish();
    });
  });
}

function runHookProcess(scriptPath, stdinPayload, { cwd, env, args = [] }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Hook process timed out: ${stderr}`));
    }, 15_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.once('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(stdinPayload);
  });
}

test('antigravityPluginFiles and antigravitySidecarConfig produce exact Antigravity manifest schemas', () => {
  const manifest = readJson(path.join(repoRoot, 'plugin.json'));
  const mcp = readJson(path.join(repoRoot, 'mcp.json'));
  const files = antigravityPluginFiles(manifest, mcp, {
    stateDir: '/tmp/bridge-state',
    installRoot: '/Users/alice/.gemini/config/plugins/multi-agent-bridge',
  });

  // Strict 8-field plugin.json (no $schema, extensions, keywords, license)
  const agPlugin = files['plugin.json'];
  assert.deepEqual(
    Object.keys(agPlugin).sort(),
    ['author', 'description', 'displayName', 'homepage', 'logo', 'name', 'repository', 'version'],
  );
  assert.equal(agPlugin.name, PLUGIN_NAME);
  assert.equal(agPlugin.displayName, 'Multi-Agent Bridge');
  assert.equal(agPlugin.version, manifest.version);
  assert.equal(agPlugin.logo, 'assets/bridge.svg');
  assert.equal(Object.hasOwn(agPlugin, '$schema'), false);
  assert.equal(Object.hasOwn(agPlugin, 'extensions'), false);
  assert.equal(Object.hasOwn(agPlugin, 'keywords'), false);
  assert.equal(Object.hasOwn(agPlugin, 'license'), false);

  // mcp_config.json uses ${PLUGIN_ROOT} and sets MULTI_AGENT_BRIDGE_CLIENT: 'antigravity'
  const mcpConfig = files['mcp_config.json'];
  const server = mcpConfig.mcpServers[PLUGIN_NAME];
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args, ['${PLUGIN_ROOT}/scripts/mcp.mjs']);
  assert.equal(server.env.MULTI_AGENT_BRIDGE_CLIENT, 'antigravity');
  assert.equal(server.env.MULTI_AGENT_BRIDGE_STATE_DIR, '/tmp/bridge-state');
  assert.equal(server.env.MULTI_AGENT_BRIDGE_INSTALL_ROOT, '/Users/alice/.gemini/config/plugins/multi-agent-bridge');

  // Root hooks.json declares SessionStart, PreInvocation, and PreToolUse (call_mcp_tool) command hooks
  const hooks = files['hooks.json']['multi-agent-bridge-caller'];
  assert.ok(Array.isArray(hooks.SessionStart) && hooks.SessionStart.length === 1);
  assert.ok(Array.isArray(hooks.PreInvocation) && hooks.PreInvocation.length === 1);
  assert.ok(Array.isArray(hooks.PreToolUse) && hooks.PreToolUse.length === 1);
  assert.equal(hooks.SessionStart[0].type, 'command');
  assert.equal(hooks.SessionStart[0].command, 'node ./hooks/antigravity-caller.mjs');
  assert.equal(hooks.PreInvocation[0].type, 'command');
  assert.equal(hooks.PreInvocation[0].command, 'node ./hooks/antigravity-caller.mjs');
  assert.equal(hooks.PreToolUse[0].matcher, 'call_mcp_tool');
  assert.deepEqual(hooks.PreToolUse[0].hooks, [
    { type: 'command', command: 'node ./hooks/antigravity-caller.mjs --event=PreToolUse', timeout: 10 },
  ]);

  // Sidecar config converts Windows backslashes to POSIX forward slashes
  const winSidecar = antigravitySidecarConfig({
    installRoot: 'C:\\Users\\Alice\\.gemini\\config\\plugins\\multi-agent-bridge\\',
  });
  assert.equal(winSidecar.command, 'node');
  assert.deepEqual(winSidecar.args, ['C:/Users/Alice/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs']);
  assert.equal(winSidecar.restart_policy, 'on-failure');
  assert.equal(winSidecar.display_name, 'Multi-Agent Bridge Host');
  assert.equal(winSidecar.args[0].includes('\\'), false);

  const macSidecar = antigravitySidecarConfig({
    installRoot: '/Users/alice/.gemini/config/plugins/multi-agent-bridge/',
  });
  assert.deepEqual(macSidecar.args, ['/Users/alice/.gemini/config/plugins/multi-agent-bridge/scripts/antigravity-host.mjs']);

  assert.throws(() => antigravitySidecarConfig({ installRoot: 'relative/path' }), /absolute/);
});

test('install.mjs --antigravity installs plugin & sidecar without touching config.json/user_config.json, starts staged MCP, and hooks resolve pinned stateDir', async t => {
  const { homeDir } = installerFixture(t);
  const agConfigDir = path.join(homeDir, '.gemini', 'config');
  fs.mkdirSync(agConfigDir, { recursive: true });

  // Pre-seed user_config.json sentinel and leave config.json absent.
  const userConfigPath = path.join(agConfigDir, 'user_config.json');
  const configPath = path.join(agConfigDir, 'config.json');
  const sentinel = JSON.stringify({ theme: 'dark', untouched: true }, null, 2) + '\n';
  fs.writeFileSync(userConfigPath, sentinel);

  const pinnedStateDir = path.join(homeDir, 'custom-shared-state');
  const prepared = await main(['--antigravity'], {
    homeDir,
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: pinnedStateDir },
    log() {},
    execute() { assert.fail('--antigravity must not invoke claude or codex CLIs'); },
  });

  const pluginDir = path.join(agConfigDir, 'plugins', PLUGIN_NAME);
  const sidecarPath = path.join(agConfigDir, 'sidecars', 'multi-agent-bridge-host', 'sidecar.json');
  assert.equal(prepared.antigravity, true);
  assert.equal(prepared.codex, false);
  assert.equal(prepared.claude, false);
  assert.equal(prepared.antigravityDestination, pluginDir);
  assert.equal(prepared.antigravitySidecarPath, sidecarPath);

  // Required plugin files exist
  for (const rel of [
    'plugin.json',
    'mcp_config.json',
    'hooks.json',
    'hooks/antigravity-caller.mjs',
    'lib/diagnostics.mjs',
    'scripts/antigravity-host.mjs',
    'scripts/diagnostics.mjs',
    'scripts/mcp.mjs',
    'config/mcp-source.json',
    'assets/bridge.svg',
  ]) {
    assert.equal(fs.existsSync(path.join(pluginDir, rel)), true, `missing staged file ${rel}`);
  }

  // config.json still absent, user_config.json byte-for-byte untouched
  assert.equal(fs.existsSync(configPath), false, 'config.json must never be created');
  assert.equal(fs.readFileSync(userConfigPath, 'utf8'), sentinel, 'user_config.json must never be modified');

  // Sidecar points to staged scripts/antigravity-host.mjs with POSIX separators
  const sidecar = readJson(sidecarPath);
  assert.equal(sidecar.command, 'node');
  assert.equal(sidecar.args[0], `${pluginDir.replace(/\\/g, '/')}/scripts/antigravity-host.mjs`);
  assert.equal(fs.existsSync(sidecar.args[0]), true);

  // Staged scripts/mcp.mjs starts cleanly and answers initialize + tools/list
  const mcpConfig = readJson(path.join(pluginDir, 'mcp_config.json'));
  const serverDef = mcpConfig.mcpServers[PLUGIN_NAME];
  const resolvedArgs = serverDef.args.map(arg => arg.replace('${PLUGIN_ROOT}', pluginDir));
  const startup = await probeMcpStartup(process.execPath, resolvedArgs, {
    cwd: pluginDir,
    env: {
      ...serverDef.env,
      MULTI_AGENT_BRIDGE_DAEMON: 'off',
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    },
  });
  const expectedVersion = readJson(path.join(repoRoot, 'package.json')).version;
  assert.equal(startup.initialize.serverInfo.name, PLUGIN_NAME);
  assert.equal(startup.initialize.serverInfo.version, expectedVersion);
  const toolNames = startup.tools.map(tool => tool.name);
  assert.ok(toolNames.includes('list_conversations'));
  assert.ok(toolNames.includes('send'));
  assert.ok(toolNames.includes('list_deliveries'));
  assert.ok(toolNames.includes('bridge_doctor'));
  assert.equal(toolNames.includes('send_to_claude'), false);
  assert.equal(toolNames.includes('send_to_codex'), false);

  // Staged README.md strips shields.io / GitHub CI badges for a clean Antigravity Overview tab, while repo README.md keeps them.
  const repoReadme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const stagedReadme = fs.readFileSync(path.join(pluginDir, 'README.md'), 'utf8');
  assert.match(repoReadme, /img\.shields\.io/);
  assert.match(repoReadme, /actions\/workflows\/test\.yml\/badge\.svg/);
  assert.doesNotMatch(stagedReadme, /img\.shields\.io/);
  assert.doesNotMatch(stagedReadme, /actions\/workflows\/test\.yml\/badge\.svg/);
  assert.match(stagedReadme, /^# Multi-Agent Bridge\r?\n\r?\nTwo-way asynchronous MCP bridge/);
  assert.equal(
    antigravityOverviewReadme('# Title\r\n\r\n![Badge](https://img.shields.io/badge/a-b)\r\n\r\nBody\r\n'),
    '# Title\r\n\r\nBody\r\n',
  );
  assert.equal(
    antigravityOverviewReadme('# Title\n\n[![CI](https://example.com/actions/workflows/test.yml/badge.svg)](x)\n\nBody\n'),
    '# Title\n\nBody\n',
  );

  // Staged hooks/antigravity-caller.mjs resolves pinned MULTI_AGENT_BRIDGE_STATE_DIR from config/mcp-source.json when env var is unset
  const decoyHome = path.join(homeDir, 'decoy-home');
  fs.mkdirSync(decoyHome, { recursive: true });
  const hookEnv = {
    HOME: decoyHome,
    USERPROFILE: decoyHome,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
  };
  const hookResult = await runHookProcess(
    path.join(pluginDir, 'hooks', 'antigravity-caller.mjs'),
    JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'ag-pinned-state-conv' }),
    { cwd: pluginDir, env: hookEnv },
  );
  assert.equal(hookResult.code, 0, hookResult.stderr);
  assert.equal(hookResult.stdout, '{}\n');

  // PreToolUse with --event=PreToolUse MUST emit empty stdout "" (never `{}\n`) while recording caller state.
  const ptuHookResult = await runHookProcess(
    path.join(pluginDir, 'hooks', 'antigravity-caller.mjs'),
    JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: 'ag-pinned-state-conv',
      toolCall: {
        id: 'call_pinned_ptu',
        name: 'call_mcp_tool',
        args: { ServerName: 'multi-agent-bridge', ToolName: 'bridge_doctor', Arguments: {} },
      },
    }),
    { cwd: pluginDir, env: hookEnv, args: ['--event=PreToolUse'] },
  );
  assert.equal(ptuHookResult.code, 0, ptuHookResult.stderr);
  assert.equal(ptuHookResult.stdout, '');

  const callersDir = path.join(pinnedStateDir, 'antigravity-callers');
  assert.equal(fs.existsSync(callersDir), true, 'hook must write callers store into pinned stateDir');
  assert.equal(fs.existsSync(path.join(pinnedStateDir, 'state.lock')), false, 'hook must stay lock-free without creating state.lock');
  const entries = fs.readdirSync(callersDir)
    .filter(name => name.endsWith('.json'))
    .map(name => readJson(path.join(callersDir, name)));
  assert.equal(entries.some(entry => entry.conversationId === 'ag-pinned-state-conv' && entry.event === 'PreInvocation'), true);
  assert.equal(entries.some(entry => entry.conversationId === 'ag-pinned-state-conv' && entry.event === 'PreToolUse'), true);
});

test('install.mjs --all skips Antigravity when ~/.gemini/config is absent and includes it when present', async t => {
  // Case 1: ~/.gemini/config absent -> Antigravity skipped
  {
    const { homeDir } = installerFixture(t);
    const prepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.equal(prepared.antigravity, false);
    assert.equal(prepared.antigravityDestination, null);
    assert.equal(fs.existsSync(path.join(homeDir, '.gemini')), false);
  }

  // Case 2: ~/.gemini/config exists -> Antigravity automatically included
  {
    const { homeDir } = installerFixture(t);
    fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
    const prepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not invoke CLIs'); },
    });
    assert.equal(prepared.antigravity, true);
    assert.equal(fs.existsSync(path.join(prepared.antigravityDestination, 'plugin.json')), true);
    assert.equal(fs.existsSync(prepared.antigravitySidecarPath), true);
  }
});

test('Antigravity upgrade/re-install is idempotent and failure rolls back both plugin and sidecar cleanly', async t => {
  // 1. Fresh --all install fails during Claude CLI step -> rolls back Antigravity plugin AND sidecar completely
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    fs.mkdirSync(agConfigDir, { recursive: true });
    const pluginDir = path.join(agConfigDir, 'plugins', PLUGIN_NAME);
    const sidecarPath = path.join(agConfigDir, 'sidecars', 'multi-agent-bridge-host', 'sidecar.json');

    await assert.rejects(
      main(['--all'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated claude install failure');
          return '[]';
        },
      }),
      /simulated claude install failure/,
    );
    assert.equal(fs.existsSync(pluginDir), false, 'fresh Antigravity plugin must be rolled back on failure');
    assert.equal(fs.existsSync(sidecarPath), false, 'fresh Antigravity sidecar must be rolled back on failure');
    assert.equal(fs.existsSync(path.dirname(sidecarPath)), false, 'fresh Antigravity sidecar directory must be removed completely on rollback');

    // A subsequent --antigravity install in the same homeDir must succeed cleanly (no unmarked leftover directory).
    const retry = await main(['--antigravity'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--antigravity must not invoke CLIs'); },
    });
    assert.equal(fs.existsSync(path.join(retry.antigravityDestination, 'plugin.json')), true);
    assert.equal(fs.existsSync(retry.antigravitySidecarPath), true);
  }

  // 2. Re-install idempotency + upgrade rollback restores previous plugin and previous sidecar
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    fs.mkdirSync(agConfigDir, { recursive: true });

    const first = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    const second = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    assert.equal(second.antigravityDestination, first.antigravityDestination);
    assert.equal(second.antigravitySidecarBackup, null, 'unchanged sidecar.json needs no rewrite or backup');

    // Run a third time to verify backup pruning bounds identical backups in ~/.gemini/config/ (never inside watched plugins/).
    await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { return '[]'; } });
    const configBackups = fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.backup-`));
    assert.equal(configBackups.length, 1, 'identical Antigravity backups in configDir should be pruned to one');
    const pluginEntries = fs.readdirSync(path.join(agConfigDir, 'plugins'));
    assert.deepEqual(pluginEntries, [PLUGIN_NAME], 'watched plugins/ directory must only contain real plugin folders, never .stage-* or .backup-*');

    // Customize sidecar.json to simulate an upgrade changing sidecar content, then fail during --all
    const priorSidecar = JSON.stringify({ command: 'node', args: ['/prior/antigravity-host.mjs'], restart_policy: 'always' }, null, 2) + '\n';
    fs.writeFileSync(first.antigravitySidecarPath, priorSidecar);

    await assert.rejects(
      main(['--all'], {
        homeDir,
        env: {},
        log() {},
        execute(app, args) {
          if (app === 'claude' && args[1] === 'install') throw new Error('simulated upgrade failure');
          return '[]';
        },
      }),
      /simulated upgrade failure/,
    );
    assert.equal(fs.existsSync(path.join(first.antigravityDestination, 'plugin.json')), true, 'prior Antigravity plugin must remain intact');
    assert.equal(fs.readFileSync(first.antigravitySidecarPath, 'utf8'), priorSidecar, 'prior sidecar.json must be restored on rollback');
  }

  // 3. prepareInstallation rollback when sidecar write itself fails inside writeJsonAtomic after plugin staging
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const sidecarDir = path.join(agConfigDir, 'sidecars', 'multi-agent-bridge-host');
    const sidecarBackupDir = path.join(sidecarDir, '.multi-agent-bridge-backups');
    // Seed sidecarDir/.bridge-installed so assertSidecarDirectoryOwned passes and plugin staging runs first,
    // while leaving .multi-agent-bridge-backups unmarked so privateBackupFolder inside writeJsonAtomic fails post-staging.
    fs.mkdirSync(sidecarBackupDir, { recursive: true });
    fs.writeFileSync(path.join(sidecarDir, '.bridge-installed'), 'multi-agent-bridge installer v2\n');
    assert.throws(
      () => prepareInstallation({ homeDir, env: {}, codex: false, claude: false, antigravity: true, log() {} }),
      /not installer-owned/,
    );
    const agPluginsDir = path.join(agConfigDir, 'plugins');
    assert.equal(fs.existsSync(agPluginsDir), true, 'plugin staging must have run before writeJsonAtomic failed');
    assert.equal(
      fs.existsSync(path.join(agPluginsDir, PLUGIN_NAME)),
      false,
      'Antigravity plugin stage must be rolled back when sidecar write fails',
    );
    assert.deepEqual(
      fs.readdirSync(agConfigDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)),
      [],
      'rollback must leave no .stage-* directories behind in configDir',
    );
    assert.deepEqual(
      fs.readdirSync(agPluginsDir).filter(name => name.startsWith(`.${PLUGIN_NAME}.stage-`)),
      [],
      'rollback must leave no .stage-* directories behind in pluginsDir',
    );
  }
});

test('C1: staged scripts/antigravity-host.mjs without ambient MULTI_AGENT_BRIDGE_STATE_DIR publishes antigravity-host.json to pinned config/mcp-source.json stateDir', async t => {
  const { homeDir } = installerFixture(t);
  const pinnedStateDir = path.join(homeDir, 'pinned-sidecar-state');
  const prepared = await main(['--antigravity'], {
    homeDir,
    env: { MULTI_AGENT_BRIDGE_STATE_DIR: pinnedStateDir },
    log() {},
    execute() { assert.fail('--antigravity must not invoke CLIs'); },
  });

  // Start a lightweight loopback HTTP server acting as the Antigravity LS.
  const lsServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversations: [] }));
  });
  await new Promise((resolve, reject) => {
    lsServer.once('error', reject);
    lsServer.listen(0, '127.0.0.1', () => { lsServer.off('error', reject); resolve(); });
  });
  t.after(() => new Promise(resolve => lsServer.close(resolve)));
  const lsAddress = `127.0.0.1:${lsServer.address().port}`;

  const decoyHome = path.join(homeDir, 'decoy-home');
  fs.mkdirSync(decoyHome, { recursive: true });
  const sidecarScript = path.join(prepared.antigravityDestination, 'scripts', 'antigravity-host.mjs');
  const childEnv = {
    HOME: decoyHome,
    USERPROFILE: decoyHome,
    ANTIGRAVITY_LS_ADDRESS: lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: 'c1-pinned-csrf-token',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
  };
  const child = spawn(process.execPath, [sidecarScript, '--exit-on-stdin-close'], {
    cwd: decoyHome,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });

  const hostFile = path.join(pinnedStateDir, 'antigravity-host.json');
  const deadline = Date.now() + 15_000;
  while (!fs.existsSync(hostFile) && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`staged sidecar exited early (${child.exitCode}): ${stderr}`);
    await delay(25);
  }
  assert.equal(fs.existsSync(hostFile), true, `expected antigravity-host.json in pinned stateDir: ${stderr}`);
  const published = readJson(hostFile);
  assert.equal(published.pid, child.pid);
  assert.equal(fs.existsSync(path.join(decoyHome, '.local', 'share', 'multi-agent-bridge')), false, 'must not write to decoy home default state dir');

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('staged sidecar did not exit on stdin EOF')), 10_000);
    child.once('close', code => { clearTimeout(timer); resolve(code); });
    child.stdin.end();
  });
  assert.equal(exitCode, 0, stderr);
  assert.equal(fs.existsSync(hostFile), false, 'antigravity-host.json must be removed on clean sidecar exit');
});

test('Installer H3 / M5 / M6: unmanaged sidecar refused, no Claude hooks in Antigravity plugin dir, and failed preflight never creates ~/.gemini/config', async t => {
  // H3: Unmanaged ~/.gemini/config/sidecars/multi-agent-bridge-host/ without .bridge-installed marker is refused without overwriting.
  {
    const { homeDir } = installerFixture(t);
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const sidecarDir = path.join(agConfigDir, 'sidecars', 'multi-agent-bridge-host');
    const sidecarPath = path.join(sidecarDir, 'sidecar.json');
    const customSidecar = JSON.stringify({ command: 'custom-user-sidecar', args: ['--keep'] }, null, 2) + '\n';
    fs.mkdirSync(sidecarDir, { recursive: true });
    fs.writeFileSync(sidecarPath, customSidecar);

    await assert.rejects(
      main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } }),
      /not installer-owned/,
    );
    assert.equal(fs.readFileSync(sidecarPath, 'utf8'), customSidecar, 'unmanaged sidecar.json must not be overwritten');
    assert.equal(fs.existsSync(path.join(agConfigDir, 'plugins', PLUGIN_NAME)), false, 'plugin stage must not be left behind');
  }

  // M5: Antigravity plugin dir must NOT contain Claude-only hooks/hooks.json or hooks/receive.js.
  {
    const { homeDir } = installerFixture(t);
    const prepared = await main(['--antigravity'], { homeDir, env: {}, log() {}, execute() { assert.fail('must not run CLIs'); } });
    assert.equal(fs.existsSync(path.join(prepared.antigravityDestination, 'hooks', 'hooks.json')), false, 'hooks/hooks.json must be excluded from Antigravity stage');
    assert.equal(fs.existsSync(path.join(prepared.antigravityDestination, 'hooks', 'receive.js')), false, 'hooks/receive.js must be excluded from Antigravity stage');
    assert.equal(fs.existsSync(path.join(prepared.antigravityDestination, 'hooks.json')), true, 'root Antigravity hooks.json must exist');
    assert.equal(fs.existsSync(path.join(prepared.antigravityDestination, 'hooks', 'antigravity-caller.mjs')), true);
  }

  // M6 + 2B-L1: Failed --antigravity preflight (including ${...} env overrides) must NOT create ~/.gemini/config/ or ~/.gemini/.
  for (const [label, makeEnv] of [
    ['invalid SSH alias', () => ({ MULTI_AGENT_BRIDGE_SSH_HOST: '-bad-option' })],
    ['legacy env var', () => ({ CLAUDE_CODEX_BRIDGE_STATE_DIR: '/tmp/legacy' })],
    ['${...} stateDir override', homeDir => ({ MULTI_AGENT_BRIDGE_STATE_DIR: path.join(homeDir, '${SECRET}', 'state') })],
    ['${...} antigravity bin override', homeDir => ({ MULTI_AGENT_BRIDGE_ANTIGRAVITY_BIN: path.join(homeDir, '${SECRET}', 'agy') })],
  ]) {
    const { homeDir } = installerFixture(t);
    const geminiDir = path.join(homeDir, '.gemini');
    assert.equal(fs.existsSync(geminiDir), false);
    await assert.rejects(
      main(['--antigravity'], { homeDir, env: makeEnv(homeDir), log() {}, execute() { assert.fail('must not run CLIs'); } }),
      undefined,
      `expected --antigravity preflight failure for ${label}`,
    );
    assert.equal(fs.existsSync(path.join(geminiDir, 'config')), false, `failed preflight (${label}) must not create ~/.gemini/config`);
    assert.equal(fs.existsSync(geminiDir), false, `failed preflight (${label}) must not create ~/.gemini`);
  }

  // 2B-L2: ~/.gemini existing as a regular file must not crash --all (skips Antigravity cleanly).
  {
    const { homeDir } = installerFixture(t);
    fs.writeFileSync(path.join(homeDir, '.gemini'), 'regular file, not a directory');
    const prepared = await main(['--all', '--prepare-only'], {
      homeDir,
      env: {},
      log() {},
      execute() { assert.fail('--prepare-only must not run CLIs'); },
    });
    assert.equal(prepared.antigravity, false);
    assert.equal(prepared.antigravityDestination, null);
    assert.equal(fs.existsSync(path.join(prepared.destination, 'package.json')), true);
  }
});
