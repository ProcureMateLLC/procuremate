import { parseSseJsonStream, SseParserError, type SseParserOptions } from '../sse-parser';

const encoder = new TextEncoder();

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

async function collect<T>(
  chunks: Uint8Array[],
  parse: (value: unknown) => T = (value) => value as T,
  options?: SseParserOptions,
): Promise<T[]> {
  const events: T[] = [];
  for await (const event of parseSseJsonStream(streamOf(chunks), parse, options)) {
    events.push(event);
  }
  return events;
}

it('parses frames split across chunks and multiple frames in one chunk', async () => {
  const first = encoder.encode('data: {"type":"activity","tool":"search-');
  const second = encoder.encode(
    'inventory"}\n\ndata: {"type":"text","delta":"ready"}\n\ndata: {"type":"done"}\n\n',
  );

  await expect(collect([first, second])).resolves.toEqual([
    { type: 'activity', tool: 'search-inventory' },
    { type: 'text', delta: 'ready' },
    { type: 'done' },
  ]);
});

it('preserves a multi-byte UTF-8 character split between chunks', async () => {
  const bytes = encoder.encode('data: {"type":"text","delta":"ready 🧤"}\n\n');
  const emojiStart = bytes.findIndex((byte) => byte === 0xf0);

  await expect(
    collect([bytes.slice(0, emojiStart + 2), bytes.slice(emojiStart + 2)]),
  ).resolves.toEqual([{ type: 'text', delta: 'ready 🧤' }]);
});

it('supports LF, CRLF, comments, blank frames, and multiple data lines', async () => {
  const payload = encoder.encode(
    ': keepalive\r\n\r\n' +
      '\r\n' +
      'event: ignored\r\n' +
      'data: {"type":"text",\r\n' +
      'data: "delta":"multi-line"}\r\n\r\n' +
      ': another keepalive\n' +
      'data:{"type":"done"}\n\n',
  );

  await expect(collect([payload])).resolves.toEqual([
    { type: 'text', delta: 'multi-line' },
    { type: 'done' },
  ]);
});

it('recognizes a CRLF delimiter split between byte chunks', async () => {
  await expect(
    collect([
      encoder.encode('data: {"type":"done"}\r'),
      encoder.encode('\n\r'),
      encoder.encode('\n'),
    ]),
  ).resolves.toEqual([{ type: 'done' }]);
});

it('passes parsed JSON through the supplied contract parser', async () => {
  const parse = jest.fn((value: unknown) => {
    if (
      typeof value !== 'object' ||
      value === null ||
      !('type' in value) ||
      value.type !== 'done'
    ) {
      throw new Error('invalid event contract');
    }
    return 'validated' as const;
  });

  await expect(collect([encoder.encode('data: {"type":"done"}\n\n')], parse)).resolves.toEqual([
    'validated',
  ]);
  expect(parse).toHaveBeenCalledWith({ type: 'done' });
});

it('rejects malformed JSON with a typed parser error', async () => {
  await expect(collect([encoder.encode('data: {not-json}\n\n')])).rejects.toEqual(
    expect.objectContaining({ code: 'malformed_json', name: 'SseParserError' }),
  );
});

it('rejects a trailing data frame that was never terminated by a blank line', async () => {
  await expect(collect([encoder.encode('data: {"type":"done"}\n')])).rejects.toEqual(
    expect.objectContaining({ code: 'truncated_frame', name: 'SseParserError' }),
  );
});

it('classifies a response-body interruption without leaking the native stream error', async () => {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(nextController) {
      controller = nextController;
    },
  });
  const events = parseSseJsonStream(stream, (value) => value);
  const pending = events.next();

  controller!.error(new Error('native socket details'));

  await expect(pending).rejects.toEqual(
    expect.objectContaining({ code: 'stream_interrupted', name: 'SseParserError' }),
  );
});

it('cancels and releases the reader when the consumer stops early', async () => {
  const cancel = jest.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"sequence":1}\n\n'));
    },
    cancel,
  });
  const events = parseSseJsonStream(stream, (value) => value);

  await expect(events.next()).resolves.toEqual({ done: false, value: { sequence: 1 } });
  await events.return(undefined);

  expect(cancel).toHaveBeenCalledTimes(1);
  expect(stream.locked).toBe(false);
});

it('aborts a pending read, cancels the reader, and removes the caller listener', async () => {
  const cancel = jest.fn();
  const controller = new AbortController();
  const removeListener = jest.spyOn(controller.signal, 'removeEventListener');
  const stream = new ReadableStream<Uint8Array>({ cancel });
  const events = parseSseJsonStream(stream, (value) => value, { signal: controller.signal });
  const pending = events.next();

  controller.abort();

  await expect(pending).rejects.toEqual(
    expect.objectContaining({ code: 'aborted', name: 'AbortError' }),
  );
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
  expect(stream.locked).toBe(false);
});

it('exposes stable error classes for callers that need protocol-specific mapping', () => {
  expect(new SseParserError('malformed_json')).toMatchObject({
    code: 'malformed_json',
    name: 'SseParserError',
  });
});
