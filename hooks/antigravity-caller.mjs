#!/usr/bin/env node
// Antigravity hook script (SessionStart, PreInvocation, PreToolUse) that records
// the active conversation identity into the shared bridge caller correlation store.
// Fails open silently and always emits `{}` on stdout so it never blocks user work.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../lib/entry-point.mjs';
import { defaultStateDir } from '../lib/store.mjs';
import { hashAntigravityArgs, recordAntigravityCaller } from '../lib/providers/antigravity/caller.mjs';

const MAX_STDIN_BYTES = 256 * 1024;
const MAX_CONFIG_BYTES = 65_536;
const STAGED_MCP_CONFIG_URL = new URL('../config/mcp-source.json', import.meta.url);

function readPinnedStateDir(configUrl = STAGED_MCP_CONFIG_URL) {
  try {
    const file = configUrl instanceof URL ? fileURLToPath(configUrl) : String(configUrl);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CONFIG_BYTES) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const pinned = parsed?.mcpServers?.['multi-agent-bridge']?.env?.MULTI_AGENT_BRIDGE_STATE_DIR;
    if (typeof pinned === 'string' && pinned.trim() && path.isAbsolute(pinned) && !pinned.includes('${')) {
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
  now = Date.now(),
  configUrl = STAGED_MCP_CONFIG_URL,
} = {}) {
  try {
    const raw = await readBoundedStream(stdin, MAX_STDIN_BYTES);
    if (raw.trim()) {
      const payload = JSON.parse(raw);
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const conversationId = payload.conversationId ?? payload.conversation_id;
        if (typeof conversationId === 'string' && conversationId.trim()) {
          const rawEvent = payload.hookEventName ?? payload.hook_event_name ?? payload.event ?? 'PreInvocation';
          const event = typeof rawEvent === 'string' && rawEvent.trim() ? rawEvent.trim() : 'PreInvocation';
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
          if (event === 'PreToolUse' && toolName === 'call_mcp_tool') {
            const wrapperArgs = parseArgs(rawArgs);
            if (!wrapperArgs || typeof wrapperArgs !== 'object' || Array.isArray(wrapperArgs)) {
              shouldRecord = false;
            } else {
              const serverName = wrapperArgs.ServerName ?? wrapperArgs.serverName;
              if (typeof serverName === 'string' &&
                  serverName !== 'multi-agent-bridge' &&
                  !serverName.endsWith('_multi-agent-bridge')) {
                shouldRecord = false;
              } else {
                const unwrappedTool = wrapperArgs.ToolName ?? wrapperArgs.toolName;
                if (typeof unwrappedTool !== 'string' || !unwrappedTool.trim()) {
                  shouldRecord = false;
                } else {
                  toolName = unwrappedTool.trim();
                  rawArgs = wrapperArgs.Arguments ?? wrapperArgs.arguments;
                }
              }
            }
          }
          if (shouldRecord) {
            const parsedArgs = parseArgs(rawArgs);
            const isEmptyRawArgs = rawArgs === undefined || rawArgs === null || (typeof rawArgs === 'string' && !rawArgs.trim());
            const argsHash = parsedArgs !== undefined
              ? hashAntigravityArgs(parsedArgs)
              : (event === 'PreToolUse' && isEmptyRawArgs ? hashAntigravityArgs({}) : undefined);
            const stateDir = resolveHookStateDir(env, configUrl);
            recordAntigravityCaller({
              stateDir,
              conversationId,
              toolCallId: typeof toolCallId === 'string' ? toolCallId : undefined,
              toolName: typeof toolName === 'string' ? toolName : undefined,
              argsHash,
              cwd,
              event,
              now,
            });
          }
        }
      }
    }
  } catch {
    // Fail open silently: never interfere with Antigravity sessions or permission policies.
  }
  try {
    stdout.write('{}\n');
  } catch {
    // Ignore stdout write errors on closed pipes.
  }
}

if (isMainModule(import.meta.url)) {
  await runAntigravityCallerHook();
}
