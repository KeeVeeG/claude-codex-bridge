// One on-disk protocol for sync maintenance callers, old binaries and async MCP mutations.
// The two drivers differ only in how they obtain process evidence, yield and wait for the callback.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { readProcessStart } from './providers/claude/process.mjs';
import { inquire, remainingMs, throwIfStopped } from './call-time.mjs';
import { ensureStateDirectory } from './state-directory.mjs';
import { readBoundedJson } from './state-files.mjs';
import { pinnedPowerShellPath, scrubChildEnv } from './child-env.mjs';
import { currentTraceId, diagEvent } from './diagnostics.mjs';
import { failure } from './outcome.mjs';

function emitLockDiag(fields, stateDir) {
  if (currentTraceId()) {
    diagEvent(fields, stateDir ? { stateDir } : undefined);
  } else if (stateDir) {
    diagEvent(fields, { stateDir });
  } else if (process.env.MULTI_AGENT_BRIDGE_STATE_DIR) {
    diagEvent(fields, { env: process.env });
  }
}

const sleep = new Int32Array(new SharedArrayBuffer(4));
const sharing = e => process.platform === 'win32' && ['EPERM', 'EBUSY', 'EACCES'].includes(e?.code);
const macStart = /^\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4}$/;
const validDate = s => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s;
const iso = raw => macStart.test(raw) && Number.isFinite(Date.parse(`${raw} UTC`)) ? new Date(Date.parse(`${raw} UTC`)).toISOString() : null;
const winMs = ft => Number((BigInt(ft) - 116444736000000000n) / 10000n);
const isFt = s => typeof s === 'string' && /^\d{1,20}$/.test(s);
let ownStart;

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
export function readMacProcessStart(pid, { spawnImpl = spawnSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const r = spawnImpl('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1000, maxBuffer: 16384, env: { ...scrubChildEnv(process.env), LC_ALL: 'C', TZ: 'UTC' } });
    return !r.error && r.status === 0 && typeof r.stdout === 'string' ? iso(r.stdout.trim()) : null;
  } catch { return null; }
}
export function macLockOwnerAlive(owner, { isAlive = processAlive, readStart = readMacProcessStart } = {}) {
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || !isAlive(owner.pid)) return false;
  if (!validDate(owner.procStartUtc)) return true; // Civil time cannot disprove a tokenless live owner.
  try { const actual = readStart(owner.pid); return !validDate(actual) || actual === owner.procStartUtc; } catch { return true; }
}

function syncStart(pid) {
  if (process.platform === 'darwin') return readMacProcessStart(pid);
  if (process.platform !== 'win32') return null;
  try {
    const r = spawnSync(pinnedPowerShellPath(process.env), ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc().ToString()`], { encoding: 'utf8', windowsHide: true, timeout: 2500, maxBuffer: 16384, env: scrubChildEnv(process.env) });
    return !r.error && r.status === 0 && isFt(r.stdout?.trim()) ? r.stdout.trim() : null;
  } catch { return null; }
}
async function asyncStart(pid, { signal, until }) {
  if (!['win32', 'darwin'].includes(process.platform)) return null;
  try {
    const value = await inquire(a => readProcessStart(pid, { signal: a.signal }), { signal, until });
    return value?.start ? (process.platform === 'win32' ? isFt(value.start) && value.start : iso(value.start)) : null;
  } catch { throwIfStopped(signal); return null; } // An inconclusive query never authorizes takeover.
}

function publish(file, owner) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(owner), { mode: 0o600, flag: 'wx' });
    try { fs.linkSync(tmp, file); } catch (e) {
      if (['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code)) throw failure('Bridge storage requires a writable local volume that supports hard links. Move the state directory with all bridge sessions stopped, then run bridge_doctor.', 'state_unavailable', { code: 'LOCK_LINKS_UNSUPPORTED' });
      throw e;
    }
  } finally { try { fs.unlinkSync(tmp); } catch {} }
}
function readOwner(file) {
  const incomplete = () => failure('The saved bridge records have an unverifiable lock owner. Quit all apps, stop all bridge servers and installers, back up the complete state and follow the offline lock recovery steps in docs/REFERENCE.md.', 'state_unavailable', { code: 'LOCK_INCOMPLETE' });
  const parentStat = fs.lstatSync(path.dirname(file));
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw incomplete();
  return readBoundedJson(file, 8192, {
    invalid: incomplete,
    validate(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Number.isSafeInteger(value.pid) || value.pid <= 0) throw incomplete();
      return value;
    },
  });
}
// Read-only doctor check. Never acquire, remove or refresh either lock while diagnosing it.
export async function inspectStateLocks(directory, { signal, probe = pid => asyncStart(pid, { signal, until: mono() + 750 }) } = {}) {
  const offline = 'Quit all apps, stop every bridge server and installer, and back up the complete state. Follow the offline lock recovery steps in docs/REFERENCE.md; do not resend to reconstruct a receipt.';
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { status: 'fail', detail: 'The lock location cannot be verified. Check the configured state directory.' };
    const ownerPath = path.join(directory, 'state.lock'), guardPath = path.join(directory, 'state.lock.recovery');
    const unknown = { status: 'fail', detail: `The lock owner cannot be verified. If another bridge is just starting, check again after it finishes. If the condition persists: ${offline}` };
    const vacant = { status: 'pass', detail: 'A recovery marker remains, but no owner lock is present. The marker does not block a new acquisition while the owner lock is absent. Leave it in place.' };
    let owner;
    try { owner = readOwner(ownerPath); } catch (e) {
      if (e.code !== 'ENOENT') return unknown;
      fs.lstatSync(guardPath); // ENOENT: neither file exists. A free lock is acquired without inspecting the marker.
      return vacant;
    }
    fs.lstatSync(guardPath); // A complete owner lock without a marker is normal.
    const prove = async value => {
      let inconclusive = false;
      const step = alive(value, { start: async pid => { const actual = await probe(pid); inconclusive = !actual; return actual; } });
      let state = step.next(); while (!state.done) state = step.next(await state.value);
      return inconclusive ? null : state.value;
    };
    const running = await prove(owner);
    if (running) return; // A live owner releases its own lock; the recovery marker matters only for takeover.
    if (running === null) return { status: 'warning', detail: 'Could not verify the lock owner. Leave the locks alone and check again after the current operation finishes.' };
    let guard;
    try { guard = readOwner(guardPath); } catch (e) { if (e.code === 'ENOENT') return; return unknown; }
    const recovering = await prove(guard);
    // A process check can yield: do not prescribe offline recovery for a lock already released or replaced.
    try { if (JSON.stringify(readOwner(ownerPath)) !== JSON.stringify(owner)) return; } catch (e) { if (e.code === 'ENOENT') return vacant; return unknown; }
    if (recovering === false) return { status: 'fail', detail: `Recovery was interrupted and its owner no longer runs. ${offline}` };
    if (recovering === null) return { status: 'warning', detail: 'Could not verify the recovery owner. Leave the locks alone and check again after the current operation finishes.' };
  } catch (e) { if (e.code !== 'ENOENT') return { status: 'fail', detail: 'The bridge could not inspect the lock location. Check access to the shared state.' }; }
}

function* alive(owner, io) {
  if (!processAlive(owner.pid)) return false;
  if (owner.pid === process.pid && !owner.procStartFt && !owner.procStartUtc && !Number.isSafeInteger(owner.procStartMs)) return true;
  if (process.platform === 'darwin' && validDate(owner.procStartUtc)) {
    const actual = yield io.start(owner.pid);
    return !validDate(actual) || actual === owner.procStartUtc;
  }
  if (process.platform === 'win32' && (isFt(owner.procStartFt) || Number.isSafeInteger(owner.procStartMs))) {
    const actual = yield io.start(owner.pid);
    if (!isFt(actual)) return true;
    if (isFt(owner.procStartFt)) return actual === owner.procStartFt;
    // Old writers used a wall-derived process origin, not the OS token. Preserve their tolerance;
    // the creation date of a lock is not proof of death across a clock adjustment.
    return Math.abs(winMs(actual) - owner.procStartMs) <= 5000;
  }
  return true;
}

// Only tokens this process ceased using may be reaped on its behalf. This is not stale-by-age
// recovery. Recheck the token for every unlink, including after a sharing violation.
const pendingRelease = new Map();
let cleaner;
function clean(file, token) {
  try { if (readOwner(file).token === token) fs.unlinkSync(file); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (pendingRelease.get(file) === token) pendingRelease.delete(file);
}
function remember(file, token) {
  pendingRelease.set(file, token);
  if (!cleaner) {
    cleaner = setInterval(() => {
      for (const [file, token] of pendingRelease) try { clean(file, token); } catch {}
      if (!pendingRelease.size) { clearInterval(cleaner); cleaner = undefined; }
    }, 1000);
    cleaner.unref();
  }
}
function* release(file, token, io) {
  const end = io.now() + 1000;
  for (;;) {
    try { clean(file, token); return; } catch (e) {
      if (sharing(e) && io.now() < end) { yield io.pause(15, false); continue; }
      remember(file, token); return; // The callback has finished. Do not turn a commit into a failed send.
    }
  }
}
// Released macOS readers distinguish an explicitly unknown start token from a legacy owner with
// only a civil timestamp. Never invite a legacy clock comparison when our start probe failed.
function publisherIdentity(platform, start) {
  if (platform === 'darwin') return { procStartUtc: validDate(start) ? start : null };
  return platform === 'win32' && isFt(start) ? { procStartFt: start, procStartMs: winMs(start) } : {};
}
function* transaction(directory, callback, io) {
  const startedAt = io.now();
  const elapsedFrom = origin => Math.max(0, Math.round(io.now() - origin));
  const busy = () => failure('Bridge state is busy. Wait for the current operation to finish, then retry.', 'state_busy');
  const check = () => {
    throwIfStopped(io.signal);
    if (io.now() >= io.until) {
      emitLockDiag({
        comp: 'store', lvl: 'error', op: 'rpc', phase: 'lock', ok: false,
        ms: elapsedFrom(startedAt), reason: 'state_busy', detail: 'lock_busy',
      }, io.stateDir);
      throw busy();
    }
  };
  // Early route-compatible writers created an empty exclusive file, then wrote its PID.
  // Give the publisher a bounded chance to finish; never unlink an incomplete owner.
  let incompleteUntil;
  const retry = function* (e) {
    if (e.code === 'LOCK_INCOMPLETE') {
      incompleteUntil ??= Math.min(io.until, io.now() + 500);
      if (io.now() >= incompleteUntil) throw e;
    } else if (!sharing(e) || io.now() >= io.until) throw e;
    throwIfStopped(io.signal); yield io.pause(15, true);
  };
  throwIfStopped(io.signal);
  ensureStateDirectory(directory);
  const lock = path.join(directory, 'state.lock'), guard = path.join(directory, 'state.lock.recovery');
  for (const file of [lock, guard]) if (pendingRelease.has(file)) try { clean(file, pendingRelease.get(file)); } catch {}
  const token = randomUUID();
  const start = ownStart ?? (yield io.start(process.pid, 2500));
  if (start) ownStart = start; // Only this same process's own immutable creation token is cached.
  const owner = { pid: process.pid, token, createdAt: Date.now(), ...publisherIdentity(process.platform, start) };
  let observedOwner;
  let contended = false;
  let tookOverStale = false;
  const acquireStartedAt = io.now();
  for (;;) {
    check();
    try { publish(lock, owner); break; } catch (e) { contended = true; if (e.code !== 'EEXIST') { yield* retry(e); continue; } }
    let other;
    try { other = readOwner(lock); } catch (e) { if (e.code !== 'ENOENT') yield* retry(e); continue; }
    // Most foreign writers finish inside one retry interval. Wait once before starting an OS
    // creation-time query; this observation never licenses removal or caches a PID's identity.
    if (typeof other.token === 'string' && other.token !== observedOwner && other.pid !== process.pid && processAlive(other.pid)) {
      observedOwner = other.token; yield io.pause(15, true); continue;
    }
    if (yield* alive(other, io)) { yield io.pause(15, true); continue; }
    check();
    try { publish(guard, owner); } catch (e) {
      if (e.code !== 'EEXIST') { yield* retry(e); continue; }
      let guardian;
      try { guardian = readOwner(guard); } catch (e) { if (e.code !== 'ENOENT') yield* retry(e); continue; }
      if (!(yield* alive(guardian, io))) {
        emitLockDiag({
          comp: 'store', lvl: 'error', op: 'rpc', phase: 'lock', ok: false,
          ms: elapsedFrom(startedAt), reason: 'state_unavailable',
          err_code: 'LOCK_RECOVERY_INTERRUPTED', detail: 'lock_recovery_interrupted',
        }, io.stateDir);
        throw failure('Bridge lock recovery was interrupted. Quit all apps, stop all bridge servers and installers, back up the complete state and follow the offline lock recovery steps in docs/REFERENCE.md.', 'state_unavailable', { code: 'LOCK_RECOVERY_INTERRUPTED' });
      }
      yield io.pause(15, true); continue;
    }
    try {
      for (;;) {
        try {
          const current = readOwner(lock);
          if (!(yield* alive(current, io))) {
            // The async proof yielded; check that it still names this complete lock immediately
            // before unlinking. The recovery guard excludes simultaneous stale-owner reapers.
            if (JSON.stringify(readOwner(lock)) === JSON.stringify(current)) {
              fs.unlinkSync(lock);
              tookOverStale = true;
              emitLockDiag({
                comp: 'store', lvl: 'warn', op: 'rpc', phase: 'lock', ok: true,
                ms: elapsedFrom(startedAt), detail: 'stale_lock_takeover',
              }, io.stateDir);
            }
          }
          break;
        } catch (e) { if (e.code === 'ENOENT') break; yield* retry(e); }
      }
    } finally { yield* release(guard, token, io); }
  }
  if (contended && !tookOverStale) {
    const acquireMs = elapsedFrom(acquireStartedAt);
    if (acquireMs >= 500) {
      emitLockDiag({
        comp: 'store', lvl: 'warn', op: 'rpc', phase: 'lock', ok: true,
        ms: acquireMs, detail: 'lock_contended',
      }, io.stateDir);
    }
  }
  try { throwIfStopped(io.signal); return yield callback(); } finally { yield* release(lock, token, io); }
}

const mono = () => performance.now();
function policy(async, { signal, now = mono, waitMs = 5000, probe, stateDir } = {}) {
  const until = now() + Math.min(waitMs, remainingMs(signal));
  return { signal, now, until, stateDir, start: probe ?? (async ? (pid, maxMs = Infinity) => asyncStart(pid, { signal, until: mono() + Math.max(0, Math.min(maxMs, until - now())) }) : syncStart),
    pause: async ? (ms, cancellable) => delay(ms, undefined, { signal: cancellable ? signal : undefined }).catch(error => { if (cancellable) throwIfStopped(signal); throw error; })
      : ms => Atomics.wait(sleep, 0, 0, ms) };
}
export function withStateLock(directory, callback, options) {
  const steps = transaction(directory, callback, policy(false, options));
  let state = steps.next(); while (!state.done) state = steps.next(state.value);
  return state.value;
}
export async function withStateLockAsync(directory, callback, options) {
  const steps = transaction(directory, callback, policy(true, options));
  let state = steps.next();
  while (!state.done) {
    let value; try { value = await state.value; } catch (e) { state = steps.throw(e); continue; }
    state = steps.next(value);
  }
  return state.value;
}
