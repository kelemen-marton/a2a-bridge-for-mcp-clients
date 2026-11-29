/** Minimal Server-Sent Events reader: yields the `data` payload of each event. */

export interface SseLimits {
  /** Largest single event (or unterminated line) accepted, in UTF-16 code units. */
  maxEventBytes?: number;
  /** Largest total stream accepted, in bytes. */
  maxTotalBytes?: number;
}

export async function* sseData(
  body: ReadableStream<Uint8Array>,
  { maxEventBytes = Number.POSITIVE_INFINITY, maxTotalBytes = Number.POSITIVE_INFINITY }: SseLimits = {},
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  let eventSize = 0;
  let total = 0;

  // Returns the completed event's data when `line` is the blank line that ends it.
  const feed = (line: string): string | undefined => {
    if (line === '') {
      eventSize = 0;
      if (!data.length) return undefined;
      const event = data.join('\n');
      data = [];
      return event;
    }
    if (line.startsWith(':')) return undefined; // comment / keep-alive
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') {
      eventSize += value.length;
      if (eventSize > maxEventBytes) throw new Error(`Stream event exceeded ${maxEventBytes} bytes`);
      data.push(value);
    }
    return undefined;
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) {
        total += value.byteLength;
        if (total > maxTotalBytes) throw new Error(`Stream exceeded ${maxTotalBytes} bytes`);
      }
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });

      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        const event = feed(line);
        if (event !== undefined) yield event;
      }
      if (buffer.length > maxEventBytes) throw new Error(`Stream line exceeded ${maxEventBytes} bytes`);

      if (done) {
        // A stream may end without the final blank line.
        const last = (buffer ? feed(buffer.replace(/\r$/, '')) : undefined) ?? feed('');
        if (last !== undefined) yield last;
        return;
      }
    }
  } finally {
    // Closes the connection if the consumer stopped early or a limit was hit.
    await reader.cancel().catch(() => {});
  }
}
