import { cleanText } from './text.ts';

/**
 * stdout is the MCP channel, so every diagnostic goes to stderr. Messages can
 * quote remote text, so control characters (terminal escapes) are removed.
 */
export function log(...args: unknown[]): void {
  console.error('[a2a-bridge]', ...args.map((a) => (typeof a === 'string' ? cleanText(a) : a)));
}
