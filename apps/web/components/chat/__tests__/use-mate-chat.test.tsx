import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useMateChat, type StoredMessage, type ThreadSummary } from '../use-mate-chat';

// useMateChat calls useRouter() at mount; stub it so the hook can render.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

// A fetch that stays pending simulates a request still in flight when the user
// double-clicks. Each accepted click is one POST that runs a write server-side,
// so a second in-flight request would double-apply the mutation.
function pendingFetch() {
  return vi.fn(
    () =>
      new Promise<Response>(() => {
        /* never resolves — stays in flight */
      }),
  );
}

/** Build a fake SSE Response whose body streams the given events. */
function sseResponse(events: unknown[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const e of events) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
      c.close();
    },
  });
  return { ok: true, status: 200, body, json: () => Promise.resolve({}) } as unknown as Response;
}

/** A threads-list response for a single thread. */
function threadsResponse(id: string): Response {
  const parsed = {
    data: [
      {
        id,
        title: 'Test thread',
        pinned: false,
        archived: false,
        last_message_preview: null,
        last_message_at: null,
        created_at: '2026-06-03T00:00:00Z',
      },
    ],
  };
  return {
    ok: true,
    status: 200,
    body: null,
    json: () => Promise.resolve(parsed),
  } as unknown as Response;
}

/** A thread-detail response (empty messages unless given). */
function threadDetailResponse(id: string, messages: StoredMessage[] = []): Response {
  const parsed = {
    data: {
      thread: {
        id,
        title: 'Test thread',
        pinned: false,
        archived: false,
        last_message_preview: null,
        last_message_at: null,
        created_at: '2026-06-03T00:00:00Z',
      },
      messages,
    },
  };
  return {
    ok: true,
    status: 200,
    body: null,
    json: () => Promise.resolve(parsed),
  } as unknown as Response;
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    body: null,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function msg(id: string, over: Partial<StoredMessage> = {}): StoredMessage {
  return {
    id,
    role: 'assistant',
    content: '',
    payload: null,
    created_at: '2026-09-10T00:00:00Z',
    ...over,
  };
}

describe('useMateChat — re-entrancy guard', () => {
  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('does not fire a second confirm while the first is in flight (prevents double-write)', () => {
    const fetchMock = pendingFetch();
    global.fetch = fetchMock;

    const { result } = renderHook(() => useMateChat({ enabled: false }));

    act(() => {
      void result.current.confirmProposal('11111111-1111-1111-1111-111111111111');
      void result.current.confirmProposal('11111111-1111-1111-1111-111111111111');
    });

    // enabled:false means the only request that can fire here is the confirm;
    // the guard must keep the second click from issuing a second one.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not fire a second cancel while the first is in flight', () => {
    const fetchMock = pendingFetch();
    global.fetch = fetchMock;

    const { result } = renderHook(() => useMateChat({ enabled: false }));

    act(() => {
      void result.current.cancelProposal('22222222-2222-2222-2222-222222222222');
      void result.current.cancelProposal('22222222-2222-2222-2222-222222222222');
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not fire a second send while the first is in flight', () => {
    const fetchMock = pendingFetch();
    global.fetch = fetchMock;

    const { result } = renderHook(() => useMateChat({ enabled: false }));
    // Seed a draft so send() has text to submit.
    act(() => {
      result.current.setDraft('add 10 gloves');
    });

    act(() => {
      void result.current.send();
      void result.current.send();
    });

    // With no active thread the first send begins thread creation (POST
    // /threads) and parks on the pending fetch. A guarded hook keeps the second
    // send from kicking off a parallel create — so exactly one request is in
    // flight. enabled:false means nothing else fetches.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('useMateChat — SSE streaming', () => {
  const THREAD_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const origFetch = global.fetch;

  afterEach(() => {
    global.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('streams text into a bubble then swaps in the persisted message', async () => {
    // Sequence of fetches the hook will make:
    // 1. GET /api/chat/threads  (initial load — enabled:true)
    // 2. GET /api/chat/threads/:id  (openThread for the first thread)
    // 3. POST /api/chat/turn  (send)
    // 4. GET /api/chat/threads  (refreshThreads after done)
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(threadsResponse(THREAD_ID)) // 1 — list
      .mockResolvedValueOnce(threadDetailResponse(THREAD_ID)) // 2 — openThread
      .mockResolvedValueOnce(
        sseResponse([
          { type: 'text', delta: 'You have ' },
          { type: 'text', delta: '5 rice.' },
          {
            type: 'done',
            message: {
              id: 'a1',
              role: 'assistant',
              content: 'You have 5 rice.',
              payload: null,
              created_at: '2026-06-03T00:00:00Z',
            },
          },
        ]),
      ) // 3 — /turn SSE
      .mockResolvedValueOnce(threadsResponse(THREAD_ID)); // 4 — refreshThreads

    global.fetch = fetchMock;

    const { result } = renderHook(() => useMateChat({ enabled: true, resume: 'latest' }));

    // Wait for the hook to finish its initial load (threads + openThread).
    await waitFor(() => expect(result.current.ready).toBe(true));

    // The hook should now have THREAD_ID active.
    expect(result.current.activeId).toBe(THREAD_ID);

    // Send a message — drives fetch #3 (SSE).
    await act(async () => {
      await result.current.send('how much rice?');
    });

    // After streaming completes the `done` event swaps the transient bubble for
    // the persisted message — assert that.
    await waitFor(() =>
      expect(
        result.current.messages.some((m) => m.id === 'a1' && m.content === 'You have 5 rice.'),
      ).toBe(true),
    );

    // The optimistic user bubble must also be present.
    expect(
      result.current.messages.some((m) => m.role === 'user' && m.content === 'how much rice?'),
    ).toBe(true);

    // Hook should be back to non-busy state.
    expect(result.current.busy).toBe(false);
    expect(result.current.streaming).toBe(false);
  });
});

describe('useMateChat — retry after a failed turn', () => {
  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
    vi.restoreAllMocks();
  });

  const THREAD = '33333333-3333-4333-8333-333333333333';

  /**
   * Route the hook's requests: thread create/list/detail succeed, and POST
   * /api/chat/turn streams whatever events the caller supplies.
   */
  function wire(turnEvents: unknown[]) {
    const turnCalls: { body: unknown }[] = [];
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/chat/turn')) {
        const raw = typeof init?.body === 'string' ? init.body : '{}';
        turnCalls.push({ body: JSON.parse(raw) as unknown });
        return Promise.resolve(sseResponse(turnEvents));
      }
      if (url.includes(`/api/chat/threads/${THREAD}`)) {
        return Promise.resolve(threadDetailResponse(THREAD));
      }
      if (url.includes('/api/chat/threads')) return Promise.resolve(threadsResponse(THREAD));
      return Promise.resolve({
        ok: true,
        status: 200,
        body: null,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    });
    global.fetch = fetchMock;
    return { fetchMock, turnCalls };
  }

  // The bug this covers: an SSE `error` event resolves the stream normally
  // rather than throwing, so the success cleanup after the loop still ran and
  // nulled the stored turn — leaving `retry` permanently undefined. The Try
  // again button could never render. The component test missed it because it
  // injects `retry` as a mock.
  it('exposes retry after a mid-stream failure', async () => {
    wire([{ type: 'error', message: 'Argus is temporarily unavailable.' }]);
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.send('how many gloves?');
    });

    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.retry).toBeTypeOf('function');
  });

  it('replays the same message when retry is invoked', async () => {
    const { turnCalls } = wire([{ type: 'error', message: 'boom' }]);
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.send('how many gloves?');
    });
    await waitFor(() => expect(result.current.retry).toBeTypeOf('function'));

    act(() => {
      result.current.retry?.();
    });

    await waitFor(() => expect(turnCalls.length).toBe(2));
    expect((turnCalls[1]?.body as { message: string }).message).toBe('how many gloves?');
  });

  it('does not offer retry after a turn that succeeded', async () => {
    wire([
      { type: 'text', delta: 'You have 5.' },
      {
        type: 'done',
        message: {
          id: 'm-1',
          role: 'assistant',
          content: 'You have 5.',
          payload: null,
          created_at: '2026-07-28T00:00:00Z',
        },
      },
    ]);
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.send('how many gloves?');
    });

    await waitFor(() => expect(result.current.busy).toBe(false));
    expect(result.current.retry).toBeUndefined();
  });
});

describe('useMateChat — credit exhaustion', () => {
  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
    vi.restoreAllMocks();
  });

  const THREAD = '44444444-4444-4444-8444-444444444444';

  /** Thread list/detail succeed; POST /turn answers with the given 402 body. */
  function wire402(error: { code?: string; message: string }) {
    global.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = urlOf(input);
      if (url.includes('/api/chat/turn')) {
        return Promise.resolve(jsonResponse(402, { ok: false, error }));
      }
      if (url.includes(`/api/chat/threads/${THREAD}`)) {
        return Promise.resolve(threadDetailResponse(THREAD));
      }
      if (url.includes('/api/chat/threads')) return Promise.resolve(threadsResponse(THREAD));
      return Promise.resolve(jsonResponse(200, {}));
    });
  }

  it('flags creditExhausted (and offers no retry) when the turn returns 402', async () => {
    wire402({ code: 'ai_credit_exhausted', message: 'Your AI credit is used up.' });

    const { result } = renderHook(() => useMateChat({ enabled: true }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.send('how many gloves?');
    });

    await waitFor(() => expect(result.current.creditExhausted).toBe(true));
    expect(result.current.error).toBeTruthy();
    // 402 is not retryable — another attempt without adding credit just 402s again.
    expect(result.current.retry).toBeUndefined();
  });

  // The billing lock (lib/billing/guard.ts) is ALSO a 402, with no code. "Add
  // credit → /settings/ai-usage" is the wrong action for a locked workspace, so
  // the status alone must never flag exhaustion.
  it('does not flag creditExhausted for a 402 that carries no exhaustion code', async () => {
    wire402({ message: 'Your workspace is locked — update billing to continue.' });

    const { result } = renderHook(() => useMateChat({ enabled: true }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.send('how many gloves?');
    });

    await waitFor(() =>
      expect(result.current.error).toBe('Your workspace is locked — update billing to continue.'),
    );
    expect(result.current.creditExhausted).toBe(false);
  });
});

describe('useMateChat — Stop mid-stream', () => {
  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const THREAD = '55555555-5555-4555-8555-555555555555';
  const proposal = {
    tool: 'move-stock' as const,
    itemId: 'i-1',
    itemName: 'Nitrile Gloves',
    fromRoomName: 'Pantry',
    toRoomId: 'room-9',
    toRoomName: 'Storage',
    quantity: 5,
  };
  const persisted = [
    msg('u-1', { role: 'user', content: 'move 5 gloves to storage' }),
    msg('a-1', { payload: { kind: 'turn', proposal } }),
  ];
  // Mirrors the server's abort path: the stopped turn is written only after it
  // notices the dropped connection, so what a reload returns depends on when
  // it arrives. `detail(n)` is the rows for the n-th GET of the thread (1 is
  // the initial open). `firstTurn`, when given, is streamed whole by the first
  // turn, so a later turn is the one that gets stopped.
  function wireStop(detail: (call: number) => StoredMessage[], firstTurn?: unknown[]) {
    let detailCalls = 0;
    let turnCalls = 0;
    global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      if (url.includes('/api/chat/turn')) {
        turnCalls += 1;
        if (firstTurn && turnCalls === 1) return Promise.resolve(sseResponse(firstTurn));
        // Streams the proposal, then hangs until Stop aborts the request — the
        // reader then rejects with AbortError, exactly as a browser's does.
        const enc = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'proposal', proposal })}\n\n`));
            init?.signal?.addEventListener('abort', () =>
              c.error(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            );
          },
        });
        return Promise.resolve({
          ok: true,
          status: 200,
          body,
          json: () => Promise.resolve({}),
        } as unknown as Response);
      }
      if (url.includes(`/api/chat/threads/${THREAD}`)) {
        detailCalls += 1;
        return Promise.resolve(threadDetailResponse(THREAD, detail(detailCalls)));
      }
      if (url.includes('/api/chat/threads')) return Promise.resolve(threadsResponse(THREAD));
      return Promise.resolve(jsonResponse(200, {}));
    });
    return { detailCalls: () => detailCalls };
  }

  /**
   * Send, wait for the card to land on the transient bubble, and hand back the
   * still-pending turn. Wrapped in an object: an async function that returned
   * the promise itself would adopt it and not resolve until the turn ended —
   * which is after Stop, the very thing the caller is about to do.
   */
  async function sendUntilCard(result: { current: ReturnType<typeof useMateChat> }) {
    await waitFor(() => expect(result.current.ready).toBe(true));
    let turn: Promise<void> | undefined;
    act(() => {
      turn = result.current.send('move 5 gloves to storage');
    });
    await waitFor(() =>
      expect(
        result.current.messages.some(
          (m) => m.id.startsWith('streaming-') && m.payload?.kind === 'turn',
        ),
      ).toBe(true),
    );
    return { turn };
  }

  // The server persists the partial turn on abort, but the client used to keep
  // the reply — proposal card included — on its transient `streaming-…` bubble.
  // Confirming that card posted to /proposals/streaming-…/confirm, a 422.
  it('reloads the thread after Stop so the persisted rows replace the placeholders', async () => {
    const calls = wireStop((n) => (n === 1 ? [] : persisted));
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    const { turn } = await sendUntilCard(result);

    act(() => {
      result.current.stop();
    });
    await act(async () => {
      await turn;
    });

    expect(result.current.messages.map((m) => m.id)).toEqual(['u-1', 'a-1']);
    expect(calls.detailCalls()).toBe(2);
    expect(result.current.busy).toBe(false);
    expect(result.current.error).toBeNull();
  });

  // The reload can beat the server's inserts and answer from before the turn.
  // Swapping that in wiped the user's message and the card off the screen with
  // nothing said, so they re-sent and produced a duplicate turn.
  it('keeps the placeholders and looks again when the reload beats the persist', async () => {
    const calls = wireStop((n) => (n === 3 ? persisted : []));
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    const { turn } = await sendUntilCard(result);
    const shownBeforeStop = result.current.messages.map((m) => m.id);

    // Only the retry pause is faked — waitFor above needs real timers.
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    act(() => {
      result.current.stop();
    });
    // The first reload has answered from before the turn: nothing vanished.
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.detailCalls()).toBe(2);
    expect(result.current.messages.map((m) => m.id)).toEqual(shownBeforeStop);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await turn;
    });

    expect(calls.detailCalls()).toBe(3);
    expect(result.current.messages.map((m) => m.id)).toEqual(['u-1', 'a-1']);
    expect(result.current.busy).toBe(false);
  });

  // A finished turn swaps only its reply for the saved row; the user's bubble
  // keeps its `local-` id. So the server's copy of that earlier message always
  // looked "not shown yet", a reload from before the stopped turn passed, and
  // the stopped turn vanished with no second look.
  it('keeps the stopped turn when the reload holds only an earlier turn of the session', async () => {
    const earlier = [
      msg('u-0', { role: 'user', content: "what's low?" }),
      msg('a-0', { content: 'Gloves are low.' }),
    ];
    const calls = wireStop(
      (n) => (n === 1 ? [] : n === 2 ? earlier : [...earlier, ...persisted]),
      [{ type: 'done', message: earlier[1] }],
    );
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => {
      await result.current.send("what's low?");
    });
    const { turn } = await sendUntilCard(result);
    const shownBeforeStop = result.current.messages.map((m) => m.id);
    expect(shownBeforeStop).toHaveLength(4);

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    act(() => {
      result.current.stop();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.detailCalls()).toBe(2);
    expect(result.current.messages.map((m) => m.id)).toEqual(shownBeforeStop);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await turn;
    });

    expect(calls.detailCalls()).toBe(3);
    expect(result.current.messages.map((m) => m.id)).toEqual(['u-0', 'a-0', 'u-1', 'a-1']);
  });

  // The server writes the user row, then the reply. A reload landing between the
  // two inserts carries a new id, but swapping it in dropped the partial reply
  // and its card.
  it('waits for the reply row when the reload lands between the two inserts', async () => {
    const calls = wireStop((n) => (n === 1 ? [] : n === 2 ? [persisted[0]!] : persisted));
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    const { turn } = await sendUntilCard(result);
    const shownBeforeStop = result.current.messages.map((m) => m.id);

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    act(() => {
      result.current.stop();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.detailCalls()).toBe(2);
    expect(result.current.messages.map((m) => m.id)).toEqual(shownBeforeStop);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await turn;
    });

    expect(calls.detailCalls()).toBe(3);
    expect(result.current.messages.map((m) => m.id)).toEqual(['u-1', 'a-1']);
  });

  // Re-sending the same words after a Stop that never synced leaves two bubbles
  // of that message on screen; the reload's copy of the first is not this turn.
  it('does not take an earlier unsynced copy of the same message for this turn', async () => {
    const again = [
      msg('u-2', { role: 'user', content: 'move 5 gloves to storage' }),
      msg('a-2', { payload: { kind: 'turn', proposal } }),
    ];
    const calls = wireStop((n) => (n <= 3 ? [] : n === 4 ? persisted : [...persisted, ...again]));
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    const first = await sendUntilCard(result);

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    act(() => {
      result.current.stop();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await first.turn;
    });
    vi.useRealTimers();

    let second: Promise<void> | undefined;
    act(() => {
      second = result.current.send('move 5 gloves to storage');
    });
    await waitFor(() =>
      expect(
        result.current.messages.filter(
          (m) => m.id.startsWith('streaming-') && m.payload?.kind === 'turn',
        ),
      ).toHaveLength(2),
    );
    const shownBeforeStop = result.current.messages.map((m) => m.id);

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    act(() => {
      result.current.stop();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.detailCalls()).toBe(4);
    expect(result.current.messages.map((m) => m.id)).toEqual(shownBeforeStop);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await second;
    });

    expect(calls.detailCalls()).toBe(5);
    expect(result.current.messages.map((m) => m.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2']);
  });

  // A failed turn writes no rows, but its message stayed on screen, so Try again
  // showed the same words twice and the stopped retry waited for a second server
  // copy that never comes — leaving its card on the `streaming-…` id.
  it('syncs a stopped retry of a turn that failed', async () => {
    const calls = wireStop(
      (n) => (n === 1 ? [] : persisted),
      [{ type: 'error', message: 'Argus is temporarily unavailable.' }],
    );
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => {
      await result.current.send('move 5 gloves to storage');
    });
    expect(result.current.messages).toEqual([]);

    act(() => {
      result.current.retry?.();
    });
    await waitFor(() =>
      expect(
        result.current.messages.some(
          (m) => m.id.startsWith('streaming-') && m.payload?.kind === 'turn',
        ),
      ).toBe(true),
    );

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    act(() => {
      result.current.stop();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    vi.useRealTimers();
    await waitFor(() => expect(result.current.busy).toBe(false));

    expect(result.current.messages.map((m) => m.id)).toEqual(['u-1', 'a-1']);
    expect(calls.detailCalls()).toBe(2);
  });

  // "Could not save the reply." comes after the user row was written, so that
  // copy of the message stays on the server with no reply after it. The stopped
  // retry is still only in once its own reply row is.
  it('syncs a stopped retry of a turn whose reply failed to save', async () => {
    const orphan = msg('u-0', { role: 'user', content: 'move 5 gloves to storage' });
    const calls = wireStop(
      (n) => (n === 1 ? [] : n === 2 ? [orphan, persisted[0]!] : [orphan, ...persisted]),
      [
        { type: 'text', delta: 'Moving 5 gloves.' },
        { type: 'error', message: 'Could not save the reply.' },
      ],
    );
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => {
      await result.current.send('move 5 gloves to storage');
    });

    act(() => {
      result.current.retry?.();
    });
    await waitFor(() =>
      expect(
        result.current.messages.some(
          (m) => m.id.startsWith('streaming-') && m.payload?.kind === 'turn',
        ),
      ).toBe(true),
    );
    const shownBeforeStop = result.current.messages.map((m) => m.id);

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    act(() => {
      result.current.stop();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.detailCalls()).toBe(2);
    expect(result.current.messages.map((m) => m.id)).toEqual(shownBeforeStop);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    vi.useRealTimers();
    await waitFor(() => expect(result.current.busy).toBe(false));

    expect(calls.detailCalls()).toBe(3);
    expect(result.current.messages.map((m) => m.id)).toEqual(['u-0', 'u-1', 'a-1']);
  });

  it('leaves the local turn on screen when the server rows never arrive', async () => {
    const calls = wireStop(() => []);
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    const { turn } = await sendUntilCard(result);
    const shownBeforeStop = result.current.messages.map((m) => m.id);

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    act(() => {
      result.current.stop();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await turn;
    });

    expect(calls.detailCalls()).toBe(3);
    expect(result.current.messages.map((m) => m.id)).toEqual(shownBeforeStop);
    expect(result.current.busy).toBe(false);
    expect(result.current.error).toBeNull();
  });
});

describe('useMateChat — thread switching', () => {
  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
    vi.restoreAllMocks();
  });

  const A = 'aaaaaaaa-0000-4000-8000-000000000001';
  const B = 'bbbbbbbb-0000-4000-8000-000000000002';

  it.each(['detail', 'list', 'error'] as const)(
    'keeps a completed new read turn when the initial %s response arrives late',
    async (delayed) => {
      let release: ((response: Response) => void) | undefined;
      let lists = 0;
      global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        if (url === '/api/chat/threads' && init?.method === 'POST')
          return Promise.resolve(jsonResponse(201, { data: { id: B } }));
        if (url === '/api/chat/turn')
          return Promise.resolve(
            sseResponse([
              { type: 'done', message: msg('answer', { content: 'Captured spend is $5.' }) },
            ]),
          );
        if (url === '/api/chat/threads') {
          lists += 1;
          if (lists === 1 && delayed === 'list')
            return new Promise<Response>((resolve) => {
              release = resolve;
            });
          return Promise.resolve(threadsResponse(lists === 1 ? A : B));
        }
        if (url === `/api/chat/threads/${A}` && delayed !== 'list')
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        return Promise.resolve(threadDetailResponse(A));
      });
      const { result } = renderHook(() => useMateChat({ enabled: true, resume: 'latest' }));
      await waitFor(() => expect(release).toBeDefined());
      await act(async () => {
        await result.current.send('What did we spend?');
      });
      expect(result.current.activeId).toBe(B);
      expect(result.current.messages.at(-1)?.content).toBe('Captured spend is $5.');

      act(() => {
        release!(
          delayed === 'error'
            ? jsonResponse(500, { error: { message: 'Old conversation unavailable' } })
            : delayed === 'detail'
              ? threadDetailResponse(A)
              : threadsResponse(A),
        );
      });
      await waitFor(() => expect(result.current.ready).toBe(true));
      expect(result.current.activeId).toBe(B);
      expect(result.current.messages.at(-1)?.content).toBe('Captured spend is $5.');
      expect(result.current.loadingThread).toBe(false);
      expect(result.current.error).toBeNull();
    },
  );

  // Two quick sidebar clicks race two GETs; the response that landed LAST used
  // to win, so the panel could settle on the thread the user clicked first.
  it('last click wins when two thread loads race', async () => {
    const deferred = new Map<string, (r: Response) => void>();
    global.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = urlOf(input);
      const id = url.includes(A) ? A : url.includes(B) ? B : null;
      return new Promise<Response>((resolve) => {
        if (id) deferred.set(id, resolve);
      });
    });

    const { result } = renderHook(() => useMateChat({ enabled: false }));
    let openA: Promise<void> | undefined;
    let openB: Promise<void> | undefined;
    act(() => {
      openA = result.current.openThread(A);
      openB = result.current.openThread(B);
    });

    // B (the later click) answers first…
    await act(async () => {
      deferred.get(B)!(threadDetailResponse(B, [msg('b-1')]));
      await openB;
    });
    expect(result.current.activeId).toBe(B);

    // …then A's slow response lands, and must be ignored.
    await act(async () => {
      deferred.get(A)!(threadDetailResponse(A, [msg('a-1')]));
      await openA;
    });
    expect(result.current.activeId).toBe(B);
    expect(result.current.messages.map((m) => m.id)).toEqual(['b-1']);
    expect(result.current.loadingThread).toBe(false);
  });

  // The reverse ordering: a stale answer must not end the loading state either,
  // or the search bar's queued page-chip ask would be un-gated while the newest
  // pick is still in flight and post into the previous thread.
  it('stays loading past a stale answer until the newest load lands', async () => {
    const deferred = new Map<string, (r: Response) => void>();
    global.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = urlOf(input);
      const id = url.includes(A) ? A : url.includes(B) ? B : null;
      return new Promise<Response>((resolve) => {
        if (id) deferred.set(id, resolve);
      });
    });

    const { result } = renderHook(() => useMateChat({ enabled: false }));
    let openA: Promise<void> | undefined;
    let openB: Promise<void> | undefined;
    act(() => {
      openA = result.current.openThread(A);
      openB = result.current.openThread(B);
    });

    // A (the earlier click) answers first — stale, and B is still on its way.
    await act(async () => {
      deferred.get(A)!(threadDetailResponse(A, [msg('a-1')]));
      await openA;
    });
    expect(result.current.activeId).toBeNull();
    expect(result.current.loadingThread).toBe(true);

    await act(async () => {
      deferred.get(B)!(threadDetailResponse(B, [msg('b-1')]));
      await openB;
    });
    expect(result.current.activeId).toBe(B);
    expect(result.current.messages.map((m) => m.id)).toEqual(['b-1']);
    expect(result.current.loadingThread).toBe(false);
  });

  // Switching mid-turn would let the streaming reply land in the wrong
  // conversation; the sidebar rows and history menu are disabled to match.
  it('ignores a thread switch while a turn is in flight', () => {
    const fetchMock = pendingFetch();
    global.fetch = fetchMock;

    const { result } = renderHook(() => useMateChat({ enabled: false }));
    act(() => {
      result.current.setDraft('add 10 gloves');
    });
    act(() => {
      void result.current.send();
    });
    act(() => {
      void result.current.openThread(A);
    });

    // Only the send's thread-create POST went out; the switch was dropped.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('useMateChat — resume: latest', () => {
  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
    vi.restoreAllMocks();
  });

  function thread(over: Partial<ThreadSummary> & { id: string }): ThreadSummary {
    return {
      title: 'Thread',
      pinned: false,
      archived: false,
      last_message_preview: null,
      last_message_at: null,
      created_at: '2026-08-01T00:00:00Z',
      ...over,
    };
  }

  function wireList(list: ThreadSummary[]) {
    global.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = urlOf(input);
      const hit = list.find((t) => url.includes(`/api/chat/threads/${t.id}`));
      if (hit) return Promise.resolve(threadDetailResponse(hit.id));
      if (url.includes('/api/chat/threads'))
        return Promise.resolve(jsonResponse(200, { data: list }));
      return Promise.resolve(jsonResponse(200, {}));
    });
  }

  // /api/chat/threads orders pinned-first, so list[0] was whatever the user
  // pinned longest ago — not where they left off.
  it('opens the thread with the newest message, not the pinned one the list puts first', async () => {
    const PINNED = 'cccccccc-0000-4000-8000-000000000001';
    const NEWER = 'dddddddd-0000-4000-8000-000000000002';
    wireList([
      thread({ id: PINNED, pinned: true, last_message_at: '2026-09-01T00:00:00Z' }),
      thread({ id: NEWER, last_message_at: '2026-09-05T00:00:00Z' }),
    ]);

    const { result } = renderHook(() => useMateChat({ enabled: true, resume: 'latest' }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.activeId).toBe(NEWER);
  });

  it('falls back to created_at for a thread with no messages yet', async () => {
    const OLD = 'eeeeeeee-0000-4000-8000-000000000001';
    const EMPTY = 'ffffffff-0000-4000-8000-000000000002';
    wireList([
      thread({ id: OLD, last_message_at: '2026-09-01T00:00:00Z' }),
      thread({ id: EMPTY, last_message_at: null, created_at: '2026-09-06T00:00:00Z' }),
    ]);

    const { result } = renderHook(() => useMateChat({ enabled: true, resume: 'latest' }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.activeId).toBe(EMPTY);
  });
});

describe('useMateChat — plain-language failures', () => {
  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
    vi.restoreAllMocks();
  });

  const THREAD = '66666666-6666-4666-8666-666666666666';

  /** Thread list/detail succeed; POST /turn does whatever `turn` says. */
  function wireTurn(turn: () => Promise<Response>) {
    global.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = urlOf(input);
      if (url.includes('/api/chat/turn')) return turn();
      if (url.includes(`/api/chat/threads/${THREAD}`)) {
        return Promise.resolve(threadDetailResponse(THREAD));
      }
      if (url.includes('/api/chat/threads')) return Promise.resolve(threadsResponse(THREAD));
      return Promise.resolve(jsonResponse(200, {}));
    });
  }

  // A thrown exception's text ("Unexpected token '<'" from an HTML error page)
  // means nothing to the user.
  it('replaces a thrown transport error with a fixed message and restores the draft', async () => {
    wireTurn(() => Promise.reject(new SyntaxError("Unexpected token '<'")));
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.send('how many gloves?');
    });

    await waitFor(() =>
      expect(result.current.error).toBe('Connection interrupted — please try again.'),
    );
    expect(result.current.draft).toBe('how many gloves?');
  });

  // A file-only turn sends a synthetic prompt the user never typed; a rejected
  // turn used to hand that sentence back as their draft.
  it('restores the typed text, not the synthetic attachment prompt, when the turn is rejected', async () => {
    wireTurn(() => Promise.resolve(jsonResponse(500, { error: { message: 'boom' } })));
    const { result } = renderHook(() => useMateChat({ enabled: true }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.send(undefined, {
        path: 'org/o/x.jpg',
        mime: 'image/jpeg',
        name: 'x.jpg',
      });
    });

    await waitFor(() => expect(result.current.error).toBe('boom'));
    expect(result.current.draft).toBe('');
  });

  it('says "no permission" for a 403 confirm rather than the server slug', async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse(403, { error: { message: 'forbidden: capability' } })),
    );
    const { result } = renderHook(() => useMateChat({ enabled: false }));

    await act(async () => {
      await result.current.confirmProposal('m-1');
    });

    expect(result.current.error).toBe("You don't have permission to do that.");
  });

  it('keeps the server message for other confirm failures', async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse(409, { error: { message: 'Already resolved.' } })),
    );
    const { result } = renderHook(() => useMateChat({ enabled: false }));

    await act(async () => {
      await result.current.confirmProposal('m-1');
    });

    expect(result.current.error).toBe('Already resolved.');
  });
});

describe('useMateChat — pin / archive failures', () => {
  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
    vi.restoreAllMocks();
  });

  // These used to swallow a non-OK response: the click simply did nothing.
  it('surfaces the server message when a pin fails', async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse(500, { error: { message: 'Thread is archived.' } })),
    );
    const { result } = renderHook(() => useMateChat({ enabled: false }));

    await act(async () => {
      await result.current.togglePin('t-1', false);
    });

    expect(result.current.error).toBe('Thread is archived.');
  });

  it('falls back to a generic message when an archive fails without one', async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: false,
        status: 500,
        body: null,
        json: () => Promise.reject(new Error('no body')),
      } as unknown as Response),
    );
    const { result } = renderHook(() => useMateChat({ enabled: false }));

    await act(async () => {
      await result.current.archiveThread('t-1');
    });

    expect(result.current.error).toBe('Could not update the conversation.');
  });

  // Offline: fetch rejects before there is any response to report. The callers
  // fire-and-forget (`void chat.togglePin(...)`), so without a catch this was an
  // unhandled rejection and, again, a click that did nothing.
  it('reports a request that never got an answer', async () => {
    global.fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    const { result } = renderHook(() => useMateChat({ enabled: false }));

    await act(async () => {
      await result.current.togglePin('t-1', false);
    });

    expect(result.current.error).toBe('Could not update the conversation.');
  });
});
