#!/usr/bin/env node
// Antigravity hook script (SessionStart, PreInvocation, PreToolUse) that records
// the active conversation identity into the lock-free shared bridge caller store.
// Fails open silently: PreToolUse emits empty stdout "" (so Antigravity never interprets
// `{}` as an empty decision and denies the tool call), while SessionStart/PreInvocation emit `{}\n`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLocalAbsolutePath } from '../lib/child-env.mjs';
import { diagEvent } from '../lib/diagnostics.mjs';
import { isMainModule } from '../lib/entry-point.mjs';
import { hasUnsafeNodeDebug } from '../lib/node-debug.mjs';
import { reasonOf } from '../lib/outcome.mjs';
import { readBoundedJson } from '../lib/state-files.mjs';
import { defaultStateDir } from '../lib/store.mjs';
import {
  BRIDGE_SERVER_NAMES,
  hashAntigravityArgs,
  normalizeBridgeToolName,
  recordAntigravityCaller,
} from '../lib/providers/antigravity/caller.mjs';

const MAX_STDIN_BYTES = 2 * 1024 * 1024;
const MAX_CONFIG_BYTES = 65_536;
const STAGED_MCP_CONFIG_URL = new URL('../config/mcp-source.json', import.meta.url);
const ALLOWED_HOOK_EVENTS = new Set(['SessionStart', 'PreInvocation', 'PreToolUse']);

function readPinnedStateDir(configUrl = STAGED_MCP_CONFIG_URL) {
  try {
    const file = configUrl instanceof URL ? fileURLToPath(configUrl) : String(configUrl);
    const parentStat = fs.lstatSync(path.dirname(file));
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) return undefined;
    const parsed = readBoundedJson(file, MAX_CONFIG_BYTES, {
      invalid: () => new Error('Invalid staged MCP config.'),
      validate: value => value,
    });
    const pinned = parsed?.mcpServers?.['multi-agent-bridge']?.env?.MULTI_AGENT_BRIDGE_STATE_DIR;
    if (typeof pinned === 'string' && pinned.trim() && isLocalAbsolutePath(pinned) && !pinned.includes('${')) {
      return pinned;
    }
  } catch {
    // Missing or unreadable staged config falls back to normal defaultStateDir resolution.
  }
  return undefined;
}

function resolveHookStateDir(env, configUrl) {
  if (env.MULTI_AGENT_BRIDGE_STATE_DIR) return defaultStateDir({ env });
  const pinned = readPinnedStateDir(configUrl);
  return defaultStateDir({ env: pinned ? { ...env, MULTI_AGENT_BRIDGE_STATE_DIR: pinned } : env });
}

function readBoundedStream(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      if (error) reject(error);
      else resolve(value);
    };
    stream.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        finish(new Error('Hook stdin payload exceeded size limit.'));
        stream.destroy?.();
        return;
      }
      chunks.push(buf);
    });
    stream.on('error', error => finish(error));
    stream.on('end', () => {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
        finish(null, text);
      } catch (error) {
        finish(error);
      }
    });
  });
}

function parseArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return undefined;
  if (typeof rawArgs === 'string') {
    if (!rawArgs.trim()) return undefined;
    try { return JSON.parse(rawArgs); } catch { return undefined; }
  }
  if (typeof rawArgs === 'object') return rawArgs;
  return undefined;
}

export async function runAntigravityCallerHook({
  stdin = process.stdin,
  stdout = process.stdout,
  env = process.env,
  argv = process.argv.slice(2),
  now = Date.now(),
  configUrl = STAGED_MCP_CONFIG_URL,
} = {}) {
  let isPreToolUse = Array.isArray(argv) && argv.includes('--event=PreToolUse');
  let hookStateDir;
  let stage = 'stdin_read';
  try {
    if (!hasUnsafeNodeDebug(env)) {
      const raw = await readBoundedStream(stdin, MAX_STDIN_BYTES);
      if (raw.trim()) {
        stage = 'json_parse';
        const payload = JSON.parse(raw);
        if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
          const fallbackEvent = isPreToolUse ? 'PreToolUse' : 'PreInvocation';
          const rawEvent = payload.hookEventName ?? payload.hook_event_name ?? payload.event ?? fallbackEvent;
          const event = typeof rawEvent === 'string' && rawEvent.trim() ? rawEvent.trim() : fallbackEvent;
          if (event === 'PreToolUse') isPreToolUse = true;
          const conversationId = payload.conversationId ?? payload.conversation_id;
          if (typeof conversationId === 'string' && conversationId.trim() && ALLOWED_HOOK_EVENTS.has(event)) {
            const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
            const toolCall = (payload.toolCall && typeof payload.toolCall === 'object' && !Array.isArray(payload.toolCall))
              ? payload.toolCall
              : (payload.tool_call && typeof payload.tool_call === 'object' && !Array.isArray(payload.tool_call))
                ? payload.tool_call
                : undefined;
            const toolCallId = toolCall?.id ?? payload.toolCallId ?? payload.tool_call_id ?? payload.toolUseId ?? payload.tool_use_id;
            let toolName = toolCall?.name ?? payload.toolName ?? payload.tool_name;
            let rawArgs = toolCall?.args ?? toolCall?.arguments ?? payload.toolInput ?? payload.tool_input;
            let shouldRecord = true;

            if (event === 'PreToolUse') {
              if (toolName === 'call_mcp_tool') {
                const wrapperArgs = parseArgs(rawArgs);
                if (!wrapperArgs || typeof wrapperArgs !== 'object' || Array.isArray(wrapperArgs)) {
                  shouldRecord = false;
                } else {
                  const serverName = wrapperArgs.ServerName ?? wrapperArgs.serverName;
                  // Fail closed when ServerName is missing, non-string, or not in the exact allowlist.
                  if (typeof serverName !== 'string' || !BRIDGE_SERVER_NAMES.has(serverName)) {
                    shouldRecord = false;
                  } else {
                    const unwrappedTool = wrapperArgs.ToolName ?? wrapperArgs.toolName;
                    const normalizedTool = normalizeBridgeToolName(unwrappedTool);
                    if (!normalizedTool) {
                      shouldRecord = false;
                    } else {
                      toolName = normalizedTool;
                      rawArgs = wrapperArgs.Arguments ?? wrapperArgs.arguments;
                    }
                  }
                }
              } else {
                const normalizedTool = normalizeBridgeToolName(toolName);
                if (!normalizedTool) {
                  shouldRecord = false;
                } else {
                  toolName = normalizedTool;
                }
              }
            }

            if (shouldRecord) {
              const parsedArgs = parseArgs(rawArgs);
              const isEmptyRawArgs = rawArgs === undefined || rawArgs === null || (typeof rawArgs === 'string' && !rawArgs.trim());
              const argsHash = event === 'PreToolUse'
                ? (parsedArgs !== undefined
                  ? hashAntigravityArgs(parsedArgs)
                  : (isEmptyRawArgs ? hashAntigravityArgs({}) : undefined))
                : undefined;
              stage = 'state_dir';
              hookStateDir = resolveHookStateDir(env, configUrl);
              stage = 'record_failed';
              recordAntigravityCaller({
                stateDir: hookStateDir,
                conversationId,
                toolCallId: typeof toolCallId === 'string' ? toolCallId : undefined,
                toolName: event === 'PreToolUse' ? toolName : undefined,
                argsHash,
                cwd,
                event,
                now,
              });
            }
          }
        }
      }
    }
  } catch (error) {
    // Fail open: emit one redacted diagnostic event only if stateDir already exists and NODE_DEBUG is safe.
    try {
      if (!hasUnsafeNodeDebug(env)) {
        const diagStateDir = hookStateDir ?? resolveHookStateDir(env, configUrl);
        if (diagStateDir) {
          const stat = fs.lstatSync(diagStateDir);
          if (stat.isDirectory() && !stat.isSymbolicLink()) {
            diagEvent({
              comp: 'ag_hook',
              lvl: 'error',
              op: 'hook',
              phase: 'record',
              app: 'antigravity',
              ok: false,
              reason: reasonOf(error),
              ...(typeof error?.code === 'string' ? { err_code: error.code } : {}),
              detail: stage,
            }, { stateDir: diagStateDir, env });
          }
        }
      }
    } catch {
      // Fail open silently: never interfere with Antigravity sessions or permission policies.
    }
  }
  if (!isPreToolUse) {
    try {
      stdout.write('{}\n');
    } catch {
      // Ignore stdout write errors on closed pipes.
    }
  }
}

if (isMainModule(import.meta.url)) {
  await runAntigravityCallerHook();
}
