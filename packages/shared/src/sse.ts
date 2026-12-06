export interface SseStream {
  getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel?(): Promise<void>;
  };
}

/**
 * Iterates SSE frames, yielding the payload of every event.
 *
 * Follows the framing rules that matter in practice:
 * - `\n` and `\r\n` line endings;
 * - multiple `data:` lines in one event are joined with `\n` (SSE spec);
 * - a final event without a trailing blank line is still flushed at EOF;
 * - comments (`:`), `id:` and `event:` lines are ignored.
 *
 * When `maxBufferChars` is set and a single event exceeds it, throws an Error.
 * The reader is cancelled when iteration stops early (e.g. after `[DONE]`), so
 * an upstream connection is not left open.
 */
export async function* parseSseStream(
  stream: SseStream,
  maxBufferChars = 0,
): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  let frameChars = 0;

  // Returns a completed event payload when `line` terminates a frame.
  const pushLine = (line: string): string | null => {
    if (line === '') {
      if (dataLines.length === 0) return null;
      const payload = dataLines.join('\n');
      dataLines = [];
      frameChars = 0;
      return payload.length > 0 ? payload : null;
    }
    if (line.startsWith('data:')) {
      // A single optional space after the colon is part of the framing.
      const value = line.slice(5).replace(/^ /, '');
      frameChars += value.length + (dataLines.length > 0 ? 1 : 0);
      if (maxBufferChars > 0 && frameChars > maxBufferChars) {
        throw new Error('stream frame too large');
      }
      dataLines.push(value);
    }
    return null;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (maxBufferChars > 0 && buffer.length > maxBufferChars) {
        throw new Error('stream frame too large');
      }
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        const event = pushLine(line);
        if (event !== null) yield event;
      }
    }

    // EOF: flush a trailing line that had no newline, then the last event.
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const line = buffer.replace(/\r$/, '');
      buffer = '';
      const event = pushLine(line);
      if (event !== null) yield event;
    }
    const trailing = pushLine('');
    if (trailing !== null) yield trailing;
  } finally {
    try {
      await reader.cancel?.();
    } catch {
      /* already closed / not cancellable */
    }
  }
}
