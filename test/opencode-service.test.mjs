import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findOpenCodeBinary, resolveOpenCodeConfigDir } from '../lib/providers/opencode/binary.mjs';
import {
  basicAuthHeader,
  discoverOpenCodeRegistrations,
  MAX_SERVICE_FILE_BYTES,
  probeOpenCodeService,
  resolveLiveOpenCodeService,
  resolveOpenCodeStateDir,
  validateLoopbackUrl,
} from '../lib/providers/opencode/service.mjs';

async function startStubServer(t, handler) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    handler(req, res);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  t.after(async () => {
    for (const s of sockets) s.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  return {
    port: server.address().port,
    url: `http://127.0.0.1:${server.address().port}`,
    server,
  };
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oc-svc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('validateLoopbackUrl enforces strict loopback http:// URLs and never leaks credentials in errors', () => {
  assert.equal(validateLoopbackUrl('http://127.0.0.1:4096'), 'http://127.0.0.1:4096');
  assert.equal(validateLoopbackUrl('http://127.0.0.1:4096/'), 'http://127.0.0.1:4096');
  assert.equal(validateLoopbackUrl('http://[::1]:4096'), 'http://[::1]:4096');
  assert.equal(validateLoopbackUrl('http://localhost:4096/'), 'http://localhost:4096');
  assert.equal(validateLoopbackUrl('HTTP://LOCALHOST:80'), 'http://localhost:80');
  assert.equal(validateLoopbackUrl('http://127.0.0.1:65535'), 'http://127.0.0.1:65535');

  const invalidUrls = [
    '',
    'https://127.0.0.1:4096',
    'http://192.168.1.10:4096',
    'http://evil.example:4096',
    'http://127.0.0.1.evil.example:4096',
    'http://127.0.0.1',
    'http://127.0.0.1:0',
    'http://127.0.0.1:65536',
    'http://127.0.0.1:04096',
    'http://opencode:SECRET_PW_999@127.0.0.1:4096',
    'http://@127.0.0.1:4096',
    'http://127.0.0.1:4096/api',
    'http://127.0.0.1:4096/?token=SECRET_PW_999',
    'http://127.0.0.1:4096/#frag',
    'http://127.1:4096',
    'http://0x7f000001:4096',
    ' http://127.0.0.1:4096',
    'http://127.0.0.1:4096\r\n',
    null,
    1234,
  ];
  for (const candidate of invalidUrls) {
    assert.throws(
      () => validateLoopbackUrl(candidate),
      err => err.reason === 'route_unavailable' && !err.message.includes('SECRET_PW_999'),
      `must reject ${String(candidate)}`,
    );
  }
});

test('basicAuthHeader encodes credentials safely and rejects control characters without echoing secrets', () => {
  assert.equal(basicAuthHeader('opencode', ''), null);
  assert.equal(basicAuthHeader('opencode', undefined), null);
  assert.equal(
    basicAuthHeader('opencode', 'my-secret'),
    `Basic ${Buffer.from('opencode:my-secret', 'utf8').toString('base64')}`,
  );
  assert.equal(
    basicAuthHeader('custom-user', 'p@ss'),
    `Basic ${Buffer.from('custom-user:p@ss', 'utf8').toString('base64')}`,
  );
  assert.throws(
    () => basicAuthHeader('opencode', 'bad\r\nSECRET_HDR'),
    err => err.reason === 'route_unverified' && !err.message.includes('SECRET_HDR'),
  );
  assert.throws(
    () => basicAuthHeader('bad:user', 'pw'),
    err => err.reason === 'route_unverified',
  );
});

test('discovery honors priority order (seam > env URL > serviceFile > service.json > service-*.json) and rejects symlinks & oversized files', async t => {
  const root = makeTempDir(t);
  const stateHome = path.join(root, 'xdg-state');
  const ocStateDir = path.join(stateHome, 'opencode');
  fs.mkdirSync(ocStateDir, { recursive: true });

  const deadServer = await startStubServer(t, (_req, res) => { res.writeHead(500); res.end(); });
  const deadUrl = deadServer.url;
  await new Promise(resolve => deadServer.server.close(resolve));

  const channelPassword = 'CHANNEL_SECRET_42';
  const liveChannel = await startStubServer(t, (req, res) => {
    const expectedAuth = basicAuthHeader('opencode', channelPassword);
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '2.5.0-beta', pid: 4321 }));
  });

  // service.json is dead -> falls back to live sibling service-beta.json
  fs.writeFileSync(path.join(ocStateDir, 'service.json'), JSON.stringify({
    url: deadUrl, pid: 1111, version: '2.5.0', password: 'DEAD_PASSWORD',
  }));
  fs.writeFileSync(path.join(ocStateDir, 'service-beta.json'), JSON.stringify({
    url: liveChannel.url, pid: 4321, version: '2.5.0-beta', password: channelPassword,
  }));

  const env = { XDG_STATE_HOME: stateHome };
  assert.equal(resolveOpenCodeStateDir(env), ocStateDir);
  const resolvedChannel = await resolveLiveOpenCodeService({ env });
  assert.equal(resolvedChannel.origin, liveChannel.url);
  assert.equal(resolvedChannel.channel, 'beta');
  assert.equal(resolvedChannel.version, '2.5.0-beta');

  // Explicit MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE overrides default dir and never falls through.
  const explicitFile = path.join(root, 'custom-service.json');
  fs.writeFileSync(explicitFile, JSON.stringify({
    url: liveChannel.url, pid: 4321, version: '2.5.0-beta', password: channelPassword,
  }));
  const byFile = await resolveLiveOpenCodeService({
    env: { ...env, MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: explicitFile },
  });
  assert.equal(byFile.source, 'file');

  // Explicit MULTI_AGENT_BRIDGE_OPENCODE_URL overrides service file.
  const envUrlServer = await startStubServer(t, (req, res) => {
    const expected = basicAuthHeader('custom', 'ENV_SECRET_PW');
    if (req.headers.authorization !== expected) {
      res.writeHead(401); res.end(); return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '2.5.0', pid: 999 }));
  });
  const byEnvUrl = await resolveLiveOpenCodeService({
    env: {
      ...env,
      MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: explicitFile,
      MULTI_AGENT_BRIDGE_OPENCODE_URL: envUrlServer.url,
      MULTI_AGENT_BRIDGE_OPENCODE_USERNAME: 'custom',
      OPENCODE_SERVER_PASSWORD: 'ENV_SECRET_PW',
    },
  });
  assert.equal(byEnvUrl.source, 'env');
  assert.equal(byEnvUrl.origin, envUrlServer.url);

  // Seam overrides env URL.
  const bySeam = await resolveLiveOpenCodeService({
    env: { MULTI_AGENT_BRIDGE_OPENCODE_URL: 'http://127.0.0.1:1' },
    opencode: { url: envUrlServer.url, username: 'custom', password: 'ENV_SECRET_PW' },
  });
  assert.equal(bySeam.source, 'seam');

  // Oversized registration file (> 64 KiB) is refused fail-closed.
  const bigFile = path.join(root, 'oversized.json');
  fs.writeFileSync(bigFile, JSON.stringify({ url: liveChannel.url, pid: 1, pad: 'x'.repeat(MAX_SERVICE_FILE_BYTES + 128) }));
  await assert.rejects(
    resolveLiveOpenCodeService({ env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: bigFile } }),
    err => err.reason === 'state_unavailable',
  );

  // Symlinked state directory (Windows junction / POSIX symlink) is refused fail-closed.
  const realTarget = path.join(root, 'real-oc');
  fs.mkdirSync(realTarget, { recursive: true });
  fs.writeFileSync(path.join(realTarget, 'service.json'), JSON.stringify({ url: liveChannel.url, pid: 4321, version: '2.5.0-beta', password: channelPassword }));
  const linkParent = path.join(root, 'link-state');
  fs.mkdirSync(linkParent, { recursive: true });
  const linkedOcDir = path.join(linkParent, 'opencode');
  fs.symlinkSync(realTarget, linkedOcDir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    resolveLiveOpenCodeService({ env: { XDG_STATE_HOME: linkParent } }),
    err => err.reason === 'state_unavailable',
  );

  // Symlinked service.json file is also refused when the OS allows creating file symlinks.
  const symDir = path.join(root, 'file-sym');
  fs.mkdirSync(symDir, { recursive: true });
  const symFile = path.join(symDir, 'service.json');
  let fileSymlinkCreated = false;
  try {
    fs.symlinkSync(explicitFile, symFile, 'file');
    fileSymlinkCreated = true;
  } catch { /* Windows without Developer Mode may refuse file symlinks */ }
  if (fileSymlinkCreated) {
    await assert.rejects(
      resolveLiveOpenCodeService({ env: { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: symFile } }),
      err => err.reason === 'state_unavailable',
    );
  }
});

test('probeOpenCodeService verifies PID/version, classifies v1 404/401/403/503/500/redirects, and never leaks passwords', async t => {
  const root = makeTempDir(t);
  const secretPassword = 'ULTRA_SECRET_OPENCODE_PASS_777';
  const expectedAuth = basicAuthHeader('opencode', secretPassword);
  let mode = 'ok';
  let redirectHit = false;

  const redirectTarget = await startStubServer(t, (_req, res) => {
    redirectHit = true;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '2.5.0', pid: 777 }));
  });

  const stub = await startStubServer(t, (req, res) => {
    if (mode === '404') { res.writeHead(404); res.end('Not Found'); return; }
    if (mode === '401') { res.writeHead(401); res.end('Unauthorized'); return; }
    if (mode === '403') { res.writeHead(403); res.end('Forbidden'); return; }
    if (mode === '503') { res.writeHead(503); res.end('Starting'); return; }
    if (mode === '500') { res.writeHead(500); res.end('Boom'); return; }
    if (mode === 'redirect') { res.writeHead(302, { Location: `${redirectTarget.url}/api/info` }); res.end(); return; }
    if (mode === 'bad_pid') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ version: '2.5.0', pid: 9999 })); return; }
    if (mode === 'bad_ver') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ version: '2.4.0', pid: 777 })); return; }
    if (mode === 'bad_json') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{not-json'); return; }
    assert.equal(req.headers.authorization, expectedAuth);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '2.5.0', pid: 777 }));
  });

  const serviceFile = path.join(root, 'service.json');
  fs.writeFileSync(serviceFile, JSON.stringify({
    url: stub.url, pid: 777, version: '2.5.0', password: secretPassword,
  }));
  const env = { MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE: serviceFile };

  // Valid 200 matching PID & version
  const ok = await probeOpenCodeService({ env });
  assert.equal(ok.reachable, true);
  assert.equal(ok.version, '2.5.0');
  assert.equal(ok.pid, 777);
  assert.doesNotMatch(JSON.stringify(ok), new RegExp(`${secretPassword}|${expectedAuth.slice(6)}`));

  // Failure matrix + password redaction check
  for (const [nextMode, expectedReason, pattern] of [
    ['404', 'protocol_incompatible', /OpenCode v2/],
    ['401', 'route_unverified', /credentials/i],
    ['403', 'route_unverified', /credentials/i],
    ['503', 'route_unavailable', /starting/i],
    ['500', 'route_unavailable', /error|unavailable/i],
    ['redirect', 'route_unverified', /redirect/i],
    ['bad_pid', 'route_unverified', /PID/],
    ['bad_ver', 'route_unverified', /version/],
    ['bad_json', 'protocol_incompatible', /OpenCode v2/],
  ]) {
    mode = nextMode;
    const probed = await probeOpenCodeService({ env });
    assert.equal(probed.reachable, false, nextMode);
    assert.equal(probed.reason, expectedReason, `${nextMode}: got ${probed.reason}`);
    assert.match(probed.detail, pattern, nextMode);
    assert.doesNotMatch(JSON.stringify(probed), new RegExp(`${secretPassword}|Basic `), `${nextMode} leaked credentials`);
    await assert.rejects(
      resolveLiveOpenCodeService({ env }),
      err => err.reason === expectedReason && !err.message.includes(secretPassword),
      `${nextMode} resolveLiveOpenCodeService`,
    );
  }
  assert.equal(redirectHit, false, 'redirect target must never be contacted');
});

test('resolveOpenCodeConfigDir and findOpenCodeBinary isolate Windows/POSIX envs and honor last-key case-insensitive overrides', t => {
  const root = makeTempDir(t);
  const customConfig = path.join(root, 'custom-oc-cfg');
  const xdgConfig = path.join(root, 'xdg-cfg');
  assert.equal(resolveOpenCodeConfigDir({ OPENCODE_CONFIG_DIR: customConfig, XDG_CONFIG_HOME: xdgConfig }), customConfig);
  assert.equal(resolveOpenCodeConfigDir({ XDG_CONFIG_HOME: xdgConfig }, { platform: 'posix' }), path.posix.join(xdgConfig, 'opencode'));
  assert.equal(resolveOpenCodeConfigDir({ HOME: '/home/alice' }, { platform: 'darwin' }), '/home/alice/.config/opencode');
  assert.equal(resolveOpenCodeConfigDir({ USERPROFILE: 'C:\\Users\\alice' }, { platform: 'win32' }), 'C:\\Users\\alice\\.config\\opencode');

  // Missing-binary isolation on Windows (all 4 env vars empty -> null even if host has opencode installed!)
  assert.equal(
    findOpenCodeBinary({ PATH: '', LOCALAPPDATA: '', APPDATA: '', USERPROFILE: '' }, { platform: 'win32' }),
    null,
  );
  // Last-key case-insensitive Windows override: later empty PATH beats earlier mixed-case Path!
  const fakeWinBinDir = path.join(root, 'win-bin');
  const fakeWinExe = path.join(fakeWinBinDir, 'opencode.exe');
  const existing = new Set([fakeWinExe, 'C:\\Users\\alice\\.opencode\\bin\\opencode.exe', 'C:\\Users\\alice\\AppData\\Roaming\\npm\\opencode.cmd']);
  const probe = candidate => existing.has(candidate);

  assert.equal(
    findOpenCodeBinary(
      { Path: fakeWinBinDir, PATH: '', LocalAppData: 'C:\\x', LOCALAPPDATA: '', AppData: 'C:\\Users\\alice\\AppData\\Roaming', APPDATA: '', UserProfile: 'C:\\Users\\alice', USERPROFILE: '' },
      { platform: 'win32', exists: probe },
    ),
    null,
    'last-key empty PATH/APPDATA/LOCALAPPDATA/USERPROFILE overrides must win on Windows',
  );
  assert.equal(
    findOpenCodeBinary({ USERPROFILE: 'C:\\Users\\alice', PATH: '', APPDATA: '', LOCALAPPDATA: '' }, { platform: 'win32', exists: probe }),
    'C:\\Users\\alice\\.opencode\\bin\\opencode.exe',
  );
  assert.equal(
    findOpenCodeBinary({ USERPROFILE: '', PATH: '', APPDATA: 'C:\\Users\\alice\\AppData\\Roaming', LOCALAPPDATA: '' }, { platform: 'win32', exists: probe }),
    'C:\\Users\\alice\\AppData\\Roaming\\npm\\opencode.cmd',
  );
  assert.equal(
    findOpenCodeBinary({ MULTI_AGENT_BRIDGE_OPENCODE_BIN: fakeWinExe, PATH: '', USERPROFILE: '', APPDATA: '', LOCALAPPDATA: '' }, { platform: 'win32', exists: probe }),
    fakeWinExe,
  );
  // Relative override fails closed
  assert.equal(
    findOpenCodeBinary({ MULTI_AGENT_BRIDGE_OPENCODE_BIN: 'opencode.exe', PATH: fakeWinBinDir }, { platform: 'win32', exists: probe }),
    null,
  );

  // POSIX paths
  const posixExisting = new Set(['/home/alice/.local/bin/opencode']);
  assert.equal(
    findOpenCodeBinary({ HOME: '/home/alice', PATH: '' }, { platform: 'darwin', exists: c => posixExisting.has(c) }),
    '/home/alice/.local/bin/opencode',
  );
  assert.equal(
    findOpenCodeBinary({ HOME: '', PATH: '' }, { platform: 'darwin', exists: c => posixExisting.has(c) }),
    null,
  );

  // discoverOpenCodeRegistrations with isolated empty env returns empty without probing host home.
  const emptyDiscovery = discoverOpenCodeRegistrations({ env: {} });
  assert.deepEqual(emptyDiscovery, { configured: false, registrations: [], issues: [] });
});
