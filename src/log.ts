import { cleanText } from './text.ts';
import { currentTrace } from './trace.ts';

/**
 * stdout is the MCP channel, so every diagnostic goes to stderr. Messages can
 * quote remote text, so control characters (terminal escapes) are removed.
 */
export function log(...args: unknown[]): void {
  const trace = currentTrace();
  const prefix = trace ? `[a2a-bridge ${trace.traceId.slice(0, 8)}]` : '[a2a-bridge]';
  console.error(prefix, ...args.map((a) => (typeof a === 'string' ? cleanText(a) : a)));
}
