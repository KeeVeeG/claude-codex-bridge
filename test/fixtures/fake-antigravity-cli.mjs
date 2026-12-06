#!/usr/bin/env node
// Fake Antigravity CLI (`agy agentapi send-message ...` / `agentapi send-message ...`)
// for unit and multi-process integration tests.
import fs from 'node:fs';

function readScenario() {
  const env = process.env;
  let fileScenario = {};
  const scenarioFile = env.FAKE_ANTIGRAVITY_SCENARIO_FILE;
  if (scenarioFile && fs.existsSync(scenarioFile)) {
    try {
      fileScenario = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
    } catch {
      fileScenario = {};
    }
  }
  return {
    mode: fileScenario.mode ?? env.FAKE_ANTIGRAVITY_MODE ?? 'ok',
    logFile: fileScenario.logFile ?? env.FAKE_ANTIGRAVITY_LOG_FILE ?? '',
    wrongRecipientId: fileScenario.wrongRecipientId ?? env.FAKE_ANTIGRAVITY_WRONG_RECIPIENT_ID ?? 'unexpected-recipient-id',
    delayMs: Number(fileScenario.delayMs ?? env.FAKE_ANTIGRAVITY_SLEEP_MS ?? 30_000),
    errorJson: fileScenario.errorJson ?? null,
    stderr: fileScenario.stderr ?? null,
    exitCode: fileScenario.exitCode ?? null,
  };
}

function parseInvocation(argv) {
  const sendIdx = argv.indexOf('send-message');
  const rest = sendIdx >= 0 ? argv.slice(sendIdx + 1) : argv;
  let title = null;
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith('--title=')) {
      title = arg.slice('--title='.length);
    } else if (arg === '--title' && i + 1 < rest.length) {
      title = rest[++i];
    } else {
      positional.push(arg);
    }
  }
  return {
    subcommand: sendIdx >= 0 ? 'send-message' : (argv[0] ?? null),
    title,
    recipientId: positional[0] ?? null,
    content: positional[1] ?? null,
  };
}

const rawArgs = process.argv.slice(2);
const parsed = parseInvocation(rawArgs);
const scenario = readScenario();

if (scenario.logFile) {
  const entry = {
    argv: rawArgs,
    subcommand: parsed.subcommand,
    title: parsed.title,
    recipientId: parsed.recipientId,
    content: parsed.content,
    lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS ?? null,
    csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN ?? null,
    hasConversationIdEnv: Object.hasOwn(process.env, 'ANTIGRAVITY_CONVERSATION_ID'),
    hasProjectIdEnv: Object.hasOwn(process.env, 'ANTIGRAVITY_PROJECT_ID'),
  };
  fs.appendFileSync(scenario.logFile, `${JSON.stringify(entry)}\n`);
}

function writeOut(text) {
  fs.writeSync(1, text);
}

function writeErr(text) {
  fs.writeSync(2, text);
}

switch (scenario.mode) {
  case 'ok':
    writeOut(`${JSON.stringify({ response: { sendMessage: { recipientId: parsed.recipientId, content: parsed.content } } })}\n`);
    process.exit(0);
    break;
  case 'wrong_recipient':
    writeOut(`${JSON.stringify({ response: { sendMessage: { recipientId: scenario.wrongRecipientId, content: parsed.content } } })}\n`);
    process.exit(0);
    break;
  case 'malformed':
    writeOut('{not-valid-json\n');
    process.exit(0);
    break;
  case 'pre_delivery_error':
    writeOut(`${JSON.stringify(scenario.errorJson ?? { error: 'invalid_argument: rejected before delivery' })}\n`);
    if (scenario.stderr) writeErr(`${scenario.stderr}\n`);
    process.exit(scenario.exitCode ?? 1);
    break;
  case 'opaque_error':
    writeErr(`${scenario.stderr ?? 'internal transport failure'}\n`);
    process.exit(scenario.exitCode ?? 1);
    break;
  case 'sleep': {
    const ms = Number.isFinite(scenario.delayMs) && scenario.delayMs > 0 ? scenario.delayMs : 30_000;
    setTimeout(() => {
      writeOut(`${JSON.stringify({ response: { sendMessage: { recipientId: parsed.recipientId, content: parsed.content } } })}\n`);
      process.exit(0);
    }, ms);
    break;
  }
  default:
    writeErr(`Unknown fake-antigravity-cli mode: ${scenario.mode}\n`);
    process.exit(2);
}
