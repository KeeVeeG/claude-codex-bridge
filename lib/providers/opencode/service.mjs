// Loopback-only service discovery, registration validation, and /api/info verification for OpenCode v2.
// Security invariants: fail-closed on symlinks, >64 KiB files, non-loopback URLs, embedded credentials,
// HTTP redirects, PID/version mismatches, and never emit passwords or Authorization headers in outputs.
import fs from 'node:fs';
import path from 'node:path';
import { CallDeadlineError, remainingMs, stopError, throwIfStopped } from '../../call-time.mjs';
import { failure } from '../../outcome.mjs';
import { sanitizeSingleLine } from '../../peer-framing.mjs';
import { readBoundedJson } from '../../state-files.mjs';
import { readEnv, resolveHomeDir } from './binary.mjs';

export const MAX_SERVICE_FILE_BYTES = 64 * 1024;
export const MAX_INFO_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
const CHANNEL_FILE_RE = /^service-[A-Za-z0-9._-]{1,64}\.json$/;
const LOOPBACK_URL_RE = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):([1-9]\d{0,4})\/?$/i;
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', '::1', 'localhost']);
const PROBE_TIMEOUT_SENTINEL = Object.freeze({ code: 'OPENCODE_TIMEOUT' });

/**
 * Resolve OpenCode's XDG state directory where service.json is written:
 * 1. XDG_STATE_HOME/opencode
 * 2. <homeDir>/.local/state/opencode
 */
export function resolveOpenCodeStateDir(env = process.env, { homeDir, platform = process.platform, fallbackToOsHome = true } = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const xdgState = readEnv(env, 'XDG_STATE_HOME', platform).trim();
  if (xdgState) return pathMod.join(xdgState, 'opencode');
  const home = resolveHomeDir(env, { homeDir, platform, fallbackToOsHome });
  if (!home) return null;
  return pathMod.join(home, '.local', 'state', 'opencode');
}

/**
 * Fail-closed validation for OpenCode loopback HTTP URLs.
 * Refuses non-http schemes, non-loopback hosts, omitted/invalid ports, userinfo, non-root paths,
 * query strings, hashes, and shorthand IP notations. Never echoes raw input in errors.
 */
export function validateLoopbackUrl(rawUrl) {
  const invalid = () => failure(
    'OpenCode service URL must be a loopback http:// URL with an explicit port and no credentials or path.',
    'route_unavailable',
  );
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl !== rawUrl.trim() || /[\r\n\0\t @]/.test(rawUrl)) {
    throw invalid();
  }
  const match = LOOPBACK_URL_RE.exec(rawUrl);
  if (!match) throw invalid();
  const host = match[1].toLowerCase();
  const port = Number.parseInt(match[2], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid();
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw invalid();
  }
  if (
    parsed.protocol !== 'http:' ||
    !ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname) ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw invalid();
  }
  return `http://${host}:${port}`;
}

/**
 * Build an HTTP Basic Authorization header value, or null when no password is configured.
 * Rejects control characters without ever reflecting credentials in error messages.
 */
export function basicAuthHeader(username = 'opencode', password = '') {
  if (password === undefined || password === null || password === '') return null;
  if (typeof password !== 'string' || /[\r\n\0]/.test(password)) {
    throw failure('OpenCode service credentials contain invalid characters.', 'route_unverified');
  }
  const user = typeof username === 'string' && username.trim() ? username : 'opencode';
  if (/[:\r\n\0]/.test(user)) {
    throw failure('OpenCode service username contains invalid characters.', 'route_unverified');
  }
  return `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
}

function readServiceRegistrationFile(filePath, { source = 'disk', channel = 'default' } = {}) {
  const dir = path.dirname(filePath);
  const dirStat = fs.lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw failure('OpenCode service registration directory is unsafe.', 'state_unavailable');
  }
  const parsed = readBoundedJson(filePath, MAX_SERVICE_FILE_BYTES, {
    invalid(phase) {
      if (phase === 'size' || phase === 'entry') {
        return failure('OpenCode service registration file is unsafe or exceeds size limits.', 'state_unavailable');
      }
      return failure('OpenCode service registration file is malformed or unreadable.', 'state_unavailable');
    },
    validate(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw failure('OpenCode service registration file has an invalid format.', 'state_unavailable');
      }
      const origin = validateLoopbackUrl(value.url);
      if (!Number.isSafeInteger(value.pid) || value.pid < 0) {
        throw failure('OpenCode service registration file contains an invalid PID.', 'state_unavailable');
      }
      if (value.version !== undefined && (typeof value.version !== 'string' || !value.version.trim() || value.version.length > 128)) {
        throw failure('OpenCode service registration file contains an invalid version.', 'state_unavailable');
      }
      if (value.password !== undefined && typeof value.password !== 'string') {
        throw failure('OpenCode service registration file contains invalid credentials.', 'state_unavailable');
      }
      if (value.username !== undefined && (typeof value.username !== 'string' || !value.username.trim())) {
        throw failure('OpenCode service registration file contains an invalid username.', 'state_unavailable');
      }
      const authHeader = basicAuthHeader(value.username ?? 'opencode', value.password ?? '');
      return {
        source,
        channel,
        origin,
        authHeader,
        pid: value.pid,
        version: value.version,
        fromDisk: true,
      };
    },
  });
  return parsed;
}

function discoverFromStateDir(stateDir) {
  let dirStat;
  try {
    dirStat = fs.lstatSync(stateDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return { configured: false, registrations: [], issues: [] };
    return {
      configured: true,
      registrations: [],
      issues: [failure('OpenCode state directory could not be read.', 'state_unavailable')],
    };
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return {
      configured: true,
      registrations: [],
      issues: [failure('OpenCode state directory must be a real directory.', 'state_unavailable')],
    };
  }

  let names;
  try {
    names = fs.readdirSync(stateDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return { configured: false, registrations: [], issues: [] };
    return {
      configured: true,
      registrations: [],
      issues: [failure('OpenCode state directory could not be listed.', 'state_unavailable')],
    };
  }

  const ordered = [];
  if (names.includes('service.json')) ordered.push({ name: 'service.json', channel: 'default' });
  const siblings = names.filter(name => CHANNEL_FILE_RE.test(name)).sort();
  for (const name of siblings) {
    ordered.push({ name, channel: name.slice('service-'.length, -'.json'.length) });
  }

  const registrations = [];
  const issues = [];
  for (const entry of ordered) {
    try {
      registrations.push(readServiceRegistrationFile(path.join(stateDir, entry.name), {
        source: 'disk',
        channel: entry.channel,
      }));
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      issues.push(error?.reason ? error : failure('OpenCode service registration file is malformed or unreadable.', 'state_unavailable'));
    }
  }
  return {
    configured: registrations.length > 0 || issues.length > 0,
    registrations,
    issues,
  };
}

function discoverFromServiceFile(filePath, source = 'file') {
  try {
    const reg = readServiceRegistrationFile(filePath, { source, channel: 'override' });
    return { configured: true, registrations: [reg], issues: [] };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { configured: true, registrations: [], issues: [] };
    }
    return {
      configured: true,
      registrations: [],
      issues: [error?.reason ? error : failure('OpenCode service registration file could not be read.', 'state_unavailable')],
    };
  }
}

/**
 * Discover OpenCode v2 service registrations in strict priority order:
 * 1. opencode test seam ({ url, serviceFile, stateDir, ... })
 * 2. Explicit MULTI_AGENT_BRIDGE_OPENCODE_URL env override
 * 3. Explicit MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE
 * 4. Default XDG state directory (service.json first, then sibling service-*.json channel files)
 */
export function discoverOpenCodeRegistrations({
  env = process.env,
  homeDir,
  platform = process.platform,
  opencode,
  fallbackToOsHome,
} = {}) {
  // 1. Test seam overrides (url, serviceFile, or stateDir)
  if (opencode && typeof opencode.url === 'string' && opencode.url.length > 0) {
    try {
      const origin = validateLoopbackUrl(opencode.url);
      const authHeader = basicAuthHeader(opencode.username ?? 'opencode', opencode.password ?? '');
      return {
        configured: true,
        registrations: [{
          source: 'seam',
          channel: 'override',
          origin,
          authHeader,
          pid: opencode.pid,
          version: opencode.version,
          fromDisk: Boolean(opencode.fromDisk),
        }],
        issues: [],
      };
    } catch (error) {
      return { configured: true, registrations: [], issues: [error] };
    }
  }
  if (opencode && typeof opencode.serviceFile === 'string' && opencode.serviceFile.trim()) {
    return discoverFromServiceFile(opencode.serviceFile.trim(), 'seam');
  }
  if (opencode && typeof opencode.stateDir === 'string' && opencode.stateDir.trim()) {
    return discoverFromStateDir(opencode.stateDir.trim());
  }

  // 2. Explicit env URL override
  const envUrl = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_URL', platform);
  if (envUrl) {
    try {
      const origin = validateLoopbackUrl(envUrl);
      const password = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_PASSWORD', platform) ||
        readEnv(env, 'OPENCODE_SERVER_PASSWORD', platform);
      const username = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_USERNAME', platform) || 'opencode';
      const authHeader = basicAuthHeader(username, password);
      return {
        configured: true,
        registrations: [{
          source: 'env',
          channel: 'override',
          origin,
          authHeader,
          pid: undefined,
          version: undefined,
          fromDisk: false,
        }],
        issues: [],
      };
    } catch (error) {
      return { configured: true, registrations: [], issues: [error] };
    }
  }

  // 3. Explicit service file override (never falls through to default state dir)
  const explicitFile = readEnv(env, 'MULTI_AGENT_BRIDGE_OPENCODE_SERVICE_FILE', platform).trim();
  if (explicitFile) {
    return discoverFromServiceFile(explicitFile, 'file');
  }

  // 4. Default XDG state directory (service.json first, then service-*.json)
  const allowOsFallback = fallbackToOsHome ?? (env === process.env);
  const stateDir = resolveOpenCodeStateDir(env, { homeDir, platform, fallbackToOsHome: allowOsFallback });
  if (!stateDir) return { configured: false, registrations: [], issues: [] };
  return discoverFromStateDir(stateDir);
}

/**
 * Read a bounded UTF-8 response body from fetch() without permitting unbounded memory growth.
 */
export async function readBoundedText(response, maxBytes, signal) {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw stopError(signal);
        }
        const { done, value } = await reader.read();
        if (done) break;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          const err = new Error('OpenCode response exceeded size limit.');
          err.code = 'RESPONSE_TOO_LARGE';
          throw err;
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }
  const arrayBuf = await response.arrayBuffer();
  if (arrayBuf.byteLength > maxBytes) {
    const err = new Error('OpenCode response exceeded size limit.');
    err.code = 'RESPONSE_TOO_LARGE';
    throw err;
  }
  return Buffer.from(arrayBuf).toString('utf8');
}

function isRedirectFetchError(error) {
  const parts = [error?.message, error?.cause?.message, error?.cause?.code].filter(Boolean).join(' ');
  return /redirect/i.test(parts);
}

/**
 * Execute one bounded HTTP request with redirect: 'error' and parent-signal propagation.
 */
export async function fetchBounded(url, {
  method = 'GET',
  headers = {},
  body,
  signal,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  throwIfStopped(signal);
  const budget = Math.min(timeoutMs, remainingMs(signal));
  if (!(budget >= 1)) {
    throw signal?.aborted ? stopError(signal) : new CallDeadlineError();
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onParentAbort, { once: true });
  if (signal?.aborted) onParentAbort();
  const timer = setTimeout(() => controller.abort(PROBE_TIMEOUT_SENTINEL), budget);
  timer.unref?.();
  try {
    return await fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'error',
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw stopError(signal);
    if (controller.signal.aborted && controller.signal.reason === PROBE_TIMEOUT_SENTINEL) {
      const timeoutError = new Error('OpenCode request timed out.');
      timeoutError.code = 'OPENCODE_TIMEOUT';
      throw timeoutError;
    }
    if (isRedirectFetchError(error)) {
      const redirectError = new Error('OpenCode HTTP redirect refused.');
      redirectError.code = 'OPENCODE_REDIRECT';
      throw redirectError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

async function probeOneRegistration(reg, { signal, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  throwIfStopped(signal);
  const headers = { Accept: 'application/json' };
  if (reg.authHeader) headers.Authorization = reg.authHeader;
  let response;
  try {
    response = await fetchBounded(`${reg.origin}/api/info`, {
      method: 'GET',
      headers,
      signal,
      timeoutMs,
      fetchImpl,
    });
  } catch (error) {
    throwIfStopped(signal);
    if (error?.code === 'OPENCODE_TIMEOUT') {
      return { reachable: false, reason: 'route_unverified', detail: 'OpenCode local service did not respond in time.' };
    }
    if (error?.code === 'OPENCODE_REDIRECT') {
      return { reachable: false, reason: 'route_unverified', detail: 'OpenCode service attempted an HTTP redirect, which is refused.' };
    }
    return { reachable: false, reason: 'route_unavailable', detail: 'OpenCode local service is unreachable.' };
  }

  if (response.status >= 300 && response.status < 400) {
    return { reachable: false, reason: 'route_unverified', detail: 'OpenCode service attempted an HTTP redirect, which is refused.' };
  }
  if (response.status === 404) {
    return {
      reachable: false,
      reason: 'protocol_incompatible',
      detail: 'OpenCode v1 or an incompatible server responded on this address. Upgrade to OpenCode v2 (@opencode/cli >= 2.0).',
    };
  }
  if (response.status === 401 || response.status === 403) {
    return { reachable: false, reason: 'route_unverified', detail: 'OpenCode service rejected authentication credentials.' };
  }
  if (response.status === 503) {
    return { reachable: false, reason: 'route_unavailable', detail: 'OpenCode service is still starting; retry shortly.' };
  }
  if (response.status !== 200) {
    return { reachable: false, reason: 'route_unavailable', detail: 'OpenCode local service returned an error.' };
  }

  let body;
  try {
    const text = await readBoundedText(response, MAX_INFO_RESPONSE_BYTES, signal);
    body = JSON.parse(text);
  } catch (error) {
    throwIfStopped(signal);
    return {
      reachable: false,
      reason: 'protocol_incompatible',
      detail: 'OpenCode service returned an unreadable /api/info payload. Upgrade to OpenCode v2 (@opencode/cli >= 2.0).',
    };
  }

  const info = body && typeof body === 'object' && !Array.isArray(body) &&
    body.data && typeof body.data === 'object' && !Array.isArray(body.data) && typeof body.version !== 'string'
    ? body.data
    : body;

  if (
    !info || typeof info !== 'object' || Array.isArray(info) ||
    typeof info.version !== 'string' || !info.version.trim() ||
    !Number.isSafeInteger(info.pid) || info.pid < 0
  ) {
    return {
      reachable: false,
      reason: 'protocol_incompatible',
      detail: 'OpenCode service returned an incompatible /api/info payload. Upgrade to OpenCode v2 (@opencode/cli >= 2.0).',
    };
  }

  // When discovered from service.json (or given expected pid/version), verify identity matches.
  if ((reg.fromDisk || reg.pid !== undefined) && info.pid !== reg.pid) {
    return {
      reachable: false,
      reason: 'route_unverified',
      detail: 'OpenCode service PID did not match its registration file.',
    };
  }
  if (typeof reg.version === 'string' && info.version !== reg.version) {
    return {
      reachable: false,
      reason: 'route_unverified',
      detail: 'OpenCode service version did not match its registration file.',
    };
  }

  return {
    reachable: true,
    version: sanitizeSingleLine(info.version, 64, 'unknown'),
    pid: info.pid,
    source: reg.source,
    channel: reg.channel,
  };
}

const FAILURE_PRIORITY = {
  protocol_incompatible: 4,
  state_unavailable: 3,
  route_unverified: 2,
  route_unavailable: 1,
};

function selectWorstFailure(failures) {
  let best = failures[0];
  for (const item of failures.slice(1)) {
    if ((FAILURE_PRIORITY[item.reason] ?? 0) > (FAILURE_PRIORITY[best.reason] ?? 0)) {
      best = item;
    }
  }
  return best;
}

/**
 * Probe the local OpenCode v2 service without exposing credentials or file paths.
 */
export async function probeOpenCodeService({
  env = process.env,
  signal,
  opencode,
  homeDir,
  platform = process.platform,
  fetchImpl,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  fallbackToOsHome,
} = {}) {
  throwIfStopped(signal);
  if (opencode?.probe) {
    return opencode.probe({ signal });
  }
  const effectiveFetch = fetchImpl ?? opencode?.fetch ?? globalThis.fetch;
  const discovered = discoverOpenCodeRegistrations({ env, homeDir, platform, opencode, fallbackToOsHome });

  const failures = discovered.issues.map(err => ({
    reason: err?.reason ?? 'state_unavailable',
    detail: err?.message ?? 'OpenCode service registration file is invalid.',
  }));

  for (const reg of discovered.registrations) {
    const result = await probeOneRegistration(reg, { signal, timeoutMs, fetchImpl: effectiveFetch });
    if (result.reachable) {
      return {
        configured: true,
        reachable: true,
        version: result.version,
        pid: result.pid,
        source: result.source,
        channel: result.channel,
        detail: `OpenCode v2 local service (v${result.version}) is reachable and verified.`,
      };
    }
    failures.push({ reason: result.reason, detail: result.detail });
  }

  if (failures.length > 0) {
    const worst = selectWorstFailure(failures);
    return {
      configured: true,
      reachable: false,
      reason: worst.reason,
      detail: worst.detail,
    };
  }

  return {
    configured: discovered.configured,
    reachable: false,
    reason: 'route_unavailable',
    detail: 'No OpenCode v2 local service registration was found. Start OpenCode v2 (without --standalone).',
  };
}

/**
 * Resolve a live, verified OpenCode v2 service endpoint for internal HTTP requests.
 * Returns internal connection credentials (authHeader) that callers must never log or expose.
 */
export async function resolveLiveOpenCodeService({
  env = process.env,
  signal,
  opencode,
  homeDir,
  platform = process.platform,
  fetchImpl,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  fallbackToOsHome,
} = {}) {
  throwIfStopped(signal);
  const effectiveFetch = fetchImpl ?? opencode?.fetch ?? globalThis.fetch;
  const discovered = discoverOpenCodeRegistrations({ env, homeDir, platform, opencode, fallbackToOsHome });

  const failures = discovered.issues.map(err => ({
    reason: err?.reason ?? 'state_unavailable',
    detail: err?.message ?? 'OpenCode service registration file is invalid.',
  }));

  for (const reg of discovered.registrations) {
    const result = await probeOneRegistration(reg, { signal, timeoutMs, fetchImpl: effectiveFetch });
    if (result.reachable) {
      return {
        origin: reg.origin,
        authHeader: reg.authHeader,
        version: result.version,
        pid: result.pid,
        source: result.source,
        channel: result.channel,
        fetchImpl: effectiveFetch,
      };
    }
    failures.push({ reason: result.reason, detail: result.detail });
  }

  if (failures.length > 0) {
    const worst = selectWorstFailure(failures);
    throw failure(worst.detail, worst.reason);
  }

  throw failure(
    'No OpenCode v2 local service registration was found. Start OpenCode v2 (without --standalone).',
    'route_unavailable',
  );
}
