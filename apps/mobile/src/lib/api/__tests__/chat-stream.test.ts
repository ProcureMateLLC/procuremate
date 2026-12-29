import type { ChatStreamEvent } from '@procuremate/shared-types';

import type { AuthorizedResponseLease, AuthorizedTransport } from '../authorized-transport';
import { streamChatTurn } from '../chat-stream';
import { ApiAbortError } from '../envelope';

const THREAD = '11111111-1111-4111-8111-111111111111';
const MESSAGE = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-08-01T12:00:00.000Z';

const doneEvent = {
  type: 'done',
  message: {
    id: MESSAGE,
    role: 'assistant',
    content: 'Two boxes are available.',
    payload: null,
    created_at: NOW,
  },
} as const satisfies ChatStreamEvent;

describe('Argus authenticated stream', () => {
  it('yields delayed events incrementally and disposes the response lease', async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(nextController) {
        controller = nextController;
      },
    });
    const { dispose, transport } = createTransport(
      new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }),
    );
    const iterator = streamChatTurn(
      { threadId: THREAD, message: 'How many gloves?' },
      { transport },
    );

    const firstResult = iterator.next();
    await waitForRequest(transport);
    controller!.enqueue(encodeEvent({ type: 'activity', tool: 'search-inventory' }));

    await expect(firstResult).resolves.toEqual({
      done: false,
      value: { type: 'activity', tool: 'search-inventory' },
    });
    expect(dispose).not.toHaveBeenCalled();

    controller!.enqueue(encodeEvent(doneEvent));
    controller!.close();
    await expect(iterator.next()).resolves.toEqual({ done: false, value: doneEvent });
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(transport.request).toHaveBeenCalledWith('/api/chat/turn', {
      body: JSON.stringify({ threadId: THREAD, message: 'How many gloves?' }),
      headers: {
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
      },
      method: 'POST',
      signal: undefined,
      timeoutMs: undefined,
    });
  });

  it('includes a validated attachment in the existing streaming turn contract', async () => {
    const { transport } = createTransport(sseResponse(doneEvent));
    const attachment = {
      path: 'org/org-1/invoice.pdf',
      mime: 'application/pdf' as const,
      name: 'invoice.pdf',
    };
    await collect(
      streamChatTurn({ threadId: THREAD, message: 'Review this', attachment }, { transport }),
    );
    expect(transport.request).toHaveBeenCalledWith(
      '/api/chat/turn',
      expect.objectContaining({
        body: JSON.stringify({ threadId: THREAD, message: 'Review this', attachment }),
      }),
    );
  });

  it('accepts an error event as a truthful terminal response', async () => {
    const event = { type: 'error', message: 'Could not finish the reply.' } as const;
    const { dispose, transport } = createTransport(sseResponse(event));

    await expect(
      collect(streamChatTurn({ threadId: THREAD, message: 'Hello' }, { transport })),
    ).resolves.toEqual([event]);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('yields a durable done event before the server closes the stream', async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(nextController) {
        controller = nextController;
      },
    });
    const { dispose, transport } = createTransport(
      new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
    );
    const iterator = streamChatTurn({ threadId: THREAD, message: 'Hello' }, { transport });
    const terminalResult = iterator.next();
    await waitForRequest(transport);

    controller!.enqueue(encodeEvent(doneEvent));
    const outcome = await settleWithin(terminalResult);
    controller!.close();

    expect(outcome).toEqual({ status: 'fulfilled', value: { done: false, value: doneEvent } });
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('keeps a durable done successful when the post-response stream is interrupted', async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(nextController) {
        controller = nextController;
      },
    });
    const response = new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    const { dispose, transport } = createTransport(response);
    const iterator = streamChatTurn({ threadId: THREAD, message: 'Hello' }, { transport });
    const terminal = iterator.next();
    await waitForRequest(transport);
    controller!.enqueue(encodeEvent(doneEvent));
    await expect(terminal).resolves.toEqual({ done: false, value: doneEvent });

    const completion = iterator.next();
    controller!.error(new Error('socket closed during title generation'));

    await expect(completion).resolves.toEqual({ done: true, value: undefined });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('keeps a durable done successful when the caller aborts post-response work', async () => {
    let bodyController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const caller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(nextController) {
        bodyController = nextController;
      },
    });
    caller.signal.addEventListener(
      'abort',
      () => bodyController!.error(new Error('fetch body aborted')),
      { once: true },
    );
    const response = new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    const { dispose, transport } = createTransport(response, caller.signal);
    const iterator = streamChatTurn(
      { threadId: THREAD, message: 'Hello' },
      { signal: caller.signal, transport },
    );
    const terminal = iterator.next();
    await waitForRequest(transport);
    bodyController!.enqueue(encodeEvent(doneEvent));
    await expect(terminal).resolves.toEqual({ done: false, value: doneEvent });

    const completion = iterator.next();
    caller.abort();

    await expect(completion).resolves.toEqual({ done: true, value: undefined });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, 'unauthorized'],
    [402, 'locked'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [409, 'conflict'],
    [422, 'validation'],
    [429, 'rate_limited'],
    [500, 'server'],
  ] as const)('maps a %i error envelope to %s', async (status, kind) => {
    const { transport } = createTransport(
      Response.json(
        { ok: false, error: { message: 'Request failed', code: 'request_failed' } },
        { status },
      ),
    );

    await expect(
      collect(streamChatTurn({ threadId: THREAD, message: 'Hello' }, { transport })),
    ).rejects.toMatchObject({ kind, status, message: 'Request failed' });
  });

  it('maps the mobile-version conflict to incompatible', async () => {
    const { transport } = createTransport(
      Response.json(
        { ok: false, error: { message: 'Update required', code: 'mobile_version' } },
        { status: 409 },
      ),
    );

    await expect(
      collect(streamChatTurn({ threadId: THREAD, message: 'Hello' }, { transport })),
    ).rejects.toMatchObject({ kind: 'incompatible', status: 409, message: 'Update required' });
  });

  it.each([
    new Response('not json', { status: 500 }),
    Response.json({ error: 'wrong envelope' }, { status: 500 }),
  ])('rejects a malformed error response as incompatible', async (response) => {
    const { transport } = createTransport(response);

    await expect(
      collect(streamChatTurn({ threadId: THREAD, message: 'Hello' }, { transport })),
    ).rejects.toMatchObject({ kind: 'incompatible', status: 500 });
  });

  it.each([
    new Response('data: {}\n\n', { headers: { 'Content-Type': 'application/json' } }),
    new Response(null, { headers: { 'Content-Type': 'text/event-stream' } }),
  ])('requires a readable event-stream response', async (response) => {
    const { transport } = createTransport(response);

    await expect(
      collect(streamChatTurn({ threadId: THREAD, message: 'Hello' }, { transport })),
    ).rejects.toMatchObject({ kind: 'incompatible', status: 200 });
  });

  it.each([
    'data: {"type":"text","delta":"partial"}\n\n',
    'data: {"type":"unknown"}\n\n',
    'data: {broken}\n\n',
    'data: {"type":"done"',
  ])('rejects malformed or unterminated streams', async (wire) => {
    const { transport } = createTransport(
      new Response(wire, { headers: { 'Content-Type': 'text/event-stream' } }),
    );

    await expect(
      collect(streamChatTurn({ threadId: THREAD, message: 'Hello' }, { transport })),
    ).rejects.toMatchObject({ kind: 'incompatible', status: 200 });
  });

  it('rejects events after the terminal event', async () => {
    const wire = `${eventWire(doneEvent)}${eventWire({ type: 'text', delta: 'late' })}`;
    const { transport } = createTransport(
      new Response(wire, { headers: { 'Content-Type': 'text/event-stream' } }),
    );

    await expect(
      collect(streamChatTurn({ threadId: THREAD, message: 'Hello' }, { transport })),
    ).rejects.toMatchObject({ kind: 'incompatible', status: 200 });
  });

  it('maps a partial response-body interruption to a typed offline problem', async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(nextController) {
        controller = nextController;
      },
    });
    const { transport } = createTransport(
      new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
    );
    const iterator = streamChatTurn({ threadId: THREAD, message: 'Hello' }, { transport });
    const first = iterator.next();
    await waitForRequest(transport);
    controller!.enqueue(encodeEvent({ type: 'text', delta: 'Partial reply' }));
    await expect(first).resolves.toEqual({
      done: false,
      value: { type: 'text', delta: 'Partial reply' },
    });

    const interrupted = iterator.next();
    controller!.error(new Error('native socket details'));

    await expect(interrupted).rejects.toEqual({
      kind: 'offline',
      message: 'The connection was interrupted',
    });
  });

  it('aborts a pending response body and disposes its lease on caller abort', async () => {
    let notifyListenerInstalled: () => void = () => undefined;
    const listenerInstalled = new Promise<void>((resolve) => {
      notifyListenerInstalled = resolve;
    });
    const controller = new AbortController();
    let bodyController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(nextController) {
        bodyController = nextController;
      },
    });
    controller.signal.addEventListener(
      'abort',
      () => bodyController!.error(new Error('fetch body aborted')),
      { once: true },
    );
    const addEventListener = controller.signal.addEventListener.bind(controller.signal);
    jest
      .spyOn(controller.signal, 'addEventListener')
      .mockImplementation((type, listener, options) => {
        addEventListener(type, listener, options);
        if (type === 'abort') notifyListenerInstalled();
      });
    const response = new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    const { dispose, transport } = createTransport(response, controller.signal);
    const result = collect(
      streamChatTurn(
        { threadId: THREAD, message: 'Hello' },
        { signal: controller.signal, transport },
      ),
    );
    await expect(settleWithin(listenerInstalled)).resolves.toEqual({ status: 'fulfilled' });

    controller.abort();

    await expect(result).rejects.toMatchObject({
      kind: 'aborted',
      name: 'AbortError',
    });
    expect(response.body?.locked).toBe(false);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed IDs and messages before authenticated IO', () => {
    const { transport } = createTransport(sseResponse(doneEvent));

    expect(() =>
      streamChatTurn({ threadId: '../foreign', message: 'Hello' }, { transport }),
    ).not.toThrow();
    return Promise.all([
      expect(
        collect(streamChatTurn({ threadId: '../foreign', message: 'Hello' }, { transport })),
      ).rejects.toBeDefined(),
      expect(
        collect(streamChatTurn({ threadId: THREAD, message: '' }, { transport })),
      ).rejects.toBeDefined(),
      expect(
        collect(streamChatTurn({ threadId: THREAD, message: 'x'.repeat(20_001) }, { transport })),
      ).rejects.toBeDefined(),
    ]).then(() => expect(transport.request).not.toHaveBeenCalled());
  });
});

function createTransport(response: Response, signal = new AbortController().signal) {
  const dispose = jest.fn();
  const lease: AuthorizedResponseLease = {
    dispose,
    race: (operation) => operation,
    response,
    signal,
    throwIfAborted: () => {
      if (signal.aborted) throw new ApiAbortError();
    },
  };
  const transport: AuthorizedTransport = { request: jest.fn().mockResolvedValue(lease) };
  return { dispose, transport };
}

function sseResponse(...events: ChatStreamEvent[]): Response {
  return new Response(events.map(eventWire).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function eventWire(event: ChatStreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function encodeEvent(event: ChatStreamEvent): Uint8Array {
  return new TextEncoder().encode(eventWire(event));
}

async function collect<T>(events: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

async function waitForRequest(transport: AuthorizedTransport): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  expect(transport.request).toHaveBeenCalledTimes(1);
}

async function settleWithin<T>(
  promise: Promise<T>,
): Promise<
  | { status: 'fulfilled'; value?: T }
  | { status: 'rejected'; reason: unknown }
  | { status: 'timed_out' }
> {
  return Promise.race([
    promise.then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (reason: unknown) => ({ status: 'rejected' as const, reason }),
    ),
    new Promise<{ status: 'timed_out' }>((resolve) => {
      setTimeout(() => resolve({ status: 'timed_out' }), 100);
    }),
  ]);
}
