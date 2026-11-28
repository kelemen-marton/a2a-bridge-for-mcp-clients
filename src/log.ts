/** stdout is the MCP channel, so every diagnostic goes to stderr. */
export function log(...args: unknown[]): void {
  console.error('[a2a-bridge]', ...args);
}
