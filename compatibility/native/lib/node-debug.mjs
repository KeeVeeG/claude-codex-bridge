import { debuglog } from 'node:util';

export const UNSAFE_NODE_DEBUG_NAMESPACES = Object.freeze([
  'child_process',
  'net',
  'http',
  'https',
  'tls',
  'http2',
  'stream',
]);

/**
 * True when Node's built-in tracing could log plaintext message bodies, child process
 * environments, or loopback/TLS headers (including ANTIGRAVITY_CSRF_TOKEN).
 */
export function hasUnsafeNodeDebug(env = process.env) {
  return UNSAFE_NODE_DEBUG_NAMESPACES.some(namespace => debuglog(namespace).enabled) ||
    Boolean(env?.NODE_DEBUG_NATIVE);
}

export const UNSAFE_NODE_DEBUG_ADVICE =
  'disable NODE_DEBUG child_process tracing (and net, http, https, tls, http2, stream, or NODE_DEBUG_NATIVE tracing), which logs message text, headers, and environments.';
