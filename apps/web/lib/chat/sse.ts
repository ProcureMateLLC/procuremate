import type { ChatStreamEvent } from './types';

/** Encode one event as an SSE `data:` frame. */
export function encodeSSE(event: ChatStreamEvent | Record<string, unknown>): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/** Parse a byte stream of SSE `data:` frames into parsed events. */
export async function* parseSSE(stream: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  // Decode incrementally with TextDecoder rather than piping through a
  // TextDecoderStream — the latter's writable side does not type-check against
  // ReadableStream<Uint8Array> under the strict lib.dom typings.
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
      if (dataLine) yield JSON.parse(dataLine.slice(5).trim());
    }
  }
}
