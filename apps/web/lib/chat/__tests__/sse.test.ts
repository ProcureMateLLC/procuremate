import { describe, it, expect } from 'vitest';
import { encodeSSE, parseSSE } from '../sse';

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
}

describe('SSE', () => {
  it('encodes an event as a data line', () => {
    expect(encodeSSE({ type: 'text', delta: 'hi' })).toBe('data: {"type":"text","delta":"hi"}\n\n');
  });

  it('round-trips events, including ones split across chunks', async () => {
    const frames = [
      encodeSSE({ type: 'activity', tool: 'search-inventory' }),
      encodeSSE({ type: 'text', delta: 'a' }),
      encodeSSE({ type: 'done', message: { id: 'm1' } }),
    ].join('');
    const stream = streamOf([frames.slice(0, 10), frames.slice(10, 40), frames.slice(40)]);
    const got: unknown[] = [];
    for await (const e of parseSSE(stream)) got.push(e);
    expect(got).toEqual([
      { type: 'activity', tool: 'search-inventory' },
      { type: 'text', delta: 'a' },
      { type: 'done', message: { id: 'm1' } },
    ]);
  });
});
