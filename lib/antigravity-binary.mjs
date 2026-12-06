// Locate the Antigravity CLI executable (agy / agentapi) without a shell.
// Windows `agentapi.bat` shims cannot be spawned safely without shell:true, so parse the
// shim conservatively to resolve its native `.exe` target and fail closed if unparseable.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { failure } from './outcome.mjs';

export const ANTIGRAVITY_MAX_ARG_UNITS = 28_000;

const SHELL_METACHARS = /[&|<>^;!\0`]/;
const HARMLESS_BAT_LINE = /^(?:@?echo\s+off|@?setlocal|@?endlocal|rem(?:\s.*)?|::.*)$/i;
const BAT_COMMAND_LINE = /^@?(?:"([^"\r\n\0]+)"|([A-Za-z]:\\[^\s"\r\n\0()]+))(?:\s+(agentapi))?(?:\s+%\*)?\s*$/i;

function readShim(file) {
  const descriptor = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(8192);
    return buffer.toString('utf8', 0, fs.readSync(descriptor, buffer, 0, buffer.length, 0));
  } finally {
    fs.closeSync(descriptor);
  }
}

function prefixArgsForCommand(command, pathMod) {
  return pathMod.basename(command).toLowerCase().startsWith('agentapi') ? [] : ['agentapi'];
}

function parseBatShim(shimPath, { exists, read }) {
  let content;
  try {
    content = read(shimPath);
  } catch {
    return null;
  }
  if (typeof content !== 'string' || !content.trim() || content.includes('\0')) return null;
  let matched = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || HARMLESS_BAT_LINE.test(line)) continue;
    if (SHELL_METACHARS.test(line)) return null;
    if (matched) return null; // Refuse multi-command shims.
    const execMatch = BAT_COMMAND_LINE.exec(line);
    if (!execMatch) return null;
    matched = { rawTarget: execMatch[1] ?? execMatch[2], hasAgentapiToken: Boolean(execMatch[3]) };
  }
  if (!matched) return null;
  let target = matched.rawTarget;
  if (/^%~?dp0%?/i.test(target)) {
    const shimDir = path.win32.dirname(shimPath);
    const rest = target.replace(/^%~?dp0%?[\\/]?/i, '');
    target = path.win32.resolve(shimDir, rest);
  }
  if (target.includes('%') || SHELL_METACHARS.test(target)) return null;
  target = path.win32.normalize(target);
  if (!path.win32.isAbsolute(target) || !/\.exe$/i.test(target)) return null;
  if (!exists(target)) return null;
  const prefixArgs = matched.hasAgentapiToken ? ['agentapi'] : prefixArgsForCommand(target, path.win32);
  return { command: target, prefixArgs };
}

export function resolveAntigravityExecutable({
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  exists = fs.existsSync,
  read = readShim,
} = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const override = env.CLAUDE_CODEX_BRIDGE_ANTIGRAVITY_BIN;
  if (override) {
    if (!exists(override)) return null;
    if (platform === 'win32' && /\.(?:bat|cmd)$/i.test(override)) {
      return parseBatShim(override, { exists, read });
    }
    return { command: override, prefixArgs: prefixArgsForCommand(override, pathMod) };
  }

  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  const rawPath = String(env.PATH ?? env.Path ?? (pathKey ? env[pathKey] : '') ?? '');
  const pathDirs = rawPath.split(platform === 'win32' ? ';' : ':').filter(Boolean);

  if (platform === 'win32') {
    const defaultBat = pathMod.join(homeDir, '.gemini', 'antigravity', 'bin', 'agentapi.bat');
    if (exists(defaultBat)) {
      const parsed = parseBatShim(defaultBat, { exists, read });
      if (parsed) return parsed;
    }
    const defaultAgy = pathMod.join(homeDir, '.gemini', 'bin', 'agy.exe');
    if (exists(defaultAgy)) return { command: defaultAgy, prefixArgs: ['agentapi'] };
    for (const directory of pathDirs) {
      const agy = pathMod.join(directory, 'agy.exe');
      if (exists(agy)) return { command: agy, prefixArgs: ['agentapi'] };
      const agentapi = pathMod.join(directory, 'agentapi.exe');
      if (exists(agentapi)) return { command: agentapi, prefixArgs: [] };
      const bat = pathMod.join(directory, 'agentapi.bat');
      if (exists(bat)) {
        const parsed = parseBatShim(bat, { exists, read });
        if (parsed) return parsed;
      }
    }
    return null;
  }

  const defaultAgy = pathMod.join(homeDir, '.gemini', 'bin', 'agy');
  if (exists(defaultAgy)) return { command: defaultAgy, prefixArgs: ['agentapi'] };
  const defaultAgentapi = pathMod.join(homeDir, '.gemini', 'antigravity', 'bin', 'agentapi');
  if (exists(defaultAgentapi)) return { command: defaultAgentapi, prefixArgs: [] };
  for (const directory of pathDirs) {
    const agy = pathMod.join(directory, 'agy');
    if (exists(agy)) return { command: agy, prefixArgs: ['agentapi'] };
    const agentapi = pathMod.join(directory, 'agentapi');
    if (exists(agentapi)) return { command: agentapi, prefixArgs: [] };
  }
  return null;
}

export function validateAntigravityMessageArgs(text, { platform = process.platform } = {}) {
  if (typeof text !== 'string' || !text.trim()) {
    throw failure('Message text must be a non-empty string.', 'invalid_argument');
  }
  if (!text.isWellFormed()) {
    throw failure('Message text contains invalid Unicode. Correct it before sending.', 'invalid_argument');
  }
  if (text.includes('\0')) {
    throw failure('Message text cannot contain NUL characters for Antigravity delivery.', 'invalid_argument');
  }
  if (platform === 'win32' && text.length > ANTIGRAVITY_MAX_ARG_UNITS) {
    throw failure(
      `Message exceeds the Windows Antigravity argument limit of ${ANTIGRAVITY_MAX_ARG_UNITS.toLocaleString('en-US')} UTF-16 units including the bridge wrapper.`,
      'queued_message_too_long',
    );
  }
}
