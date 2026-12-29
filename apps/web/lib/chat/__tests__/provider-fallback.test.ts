import { describe, it, expect, vi } from 'vitest';
import type {
  StreamingAnthropic,
  StreamedTurn,
  AnthropicResponse,
  MessageRequest,
} from '../anthropic-stream';
import { createFallbackStreaming, isRetryableProviderError } from '../provider-fallback';

const REQ: MessageRequest = {
  model: 'm',
  max_tokens: 10,
  system: [{ type: 'text', text: 's' }],
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
};

function httpError(status: number): Error {
  const e = new Error(`http ${status}`);
  (e as { status?: number }).status = status;
  return e;
}

/** A one-shot provider whose turn either resolves with `res`, or (if `emit` is
 *  set) streams `emit` text first, then rejects with `err`. */
function provider(opts: { res?: AnthropicResponse; err?: Error; emit?: string }): {
  p: StreamingAnthropic;
  calls: () => number;
} {
  let calls = 0;
  const p: StreamingAnthropic = {
    streamMessage(): StreamedTurn {
      calls++;
      let cb: (d: string) => void = () => {
        /* replaced by onText() */
      };
      return {
        onText(fn) {
          cb = fn;
        },
        finalMessage(): Promise<AnthropicResponse> {
          if (opts.emit) cb(opts.emit);
          if (opts.err) return Promise.reject(opts.err);
          return Promise.resolve(
            opts.res ?? { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
          );
        },
      };
    },
  };
  return { p, calls: () => calls };
}

describe('isRetryableProviderError', () => {
  it.each([401, 403, 429, 500, 503])('retries on %i', (s) => {
    expect(isRetryableProviderError(httpError(s))).toBe(true);
  });
  it('does NOT retry a 400 (bad request fails the same on either provider)', () => {
    expect(isRetryableProviderError(httpError(400))).toBe(false);
  });
  it('does NOT retry a user abort', () => {
    const e = new Error('aborted');
    e.name = 'AbortError';
    expect(isRetryableProviderError(e)).toBe(false);
  });
  it('retries a transport failure with no status', () => {
    expect(isRetryableProviderError(new Error('fetch failed'))).toBe(true);
    expect(isRetryableProviderError(new Error('nope'))).toBe(false);
  });
});

describe('createFallbackStreaming', () => {
  it('returns the primary result and never builds the fallback on success', async () => {
    const primary = provider({
      res: { content: [{ type: 'text', text: 'A' }], stop_reason: 'end_turn' },
    });
    const makeFallback = vi.fn(() => provider({}).p);
    const wrapped = createFallbackStreaming(primary.p, makeFallback);
    const res = await wrapped.streamMessage(REQ).finalMessage();
    expect(res.content).toEqual([{ type: 'text', text: 'A' }]);
    expect(makeFallback).not.toHaveBeenCalled();
  });

  it('falls back to OpenAI on a 401 with no streamed text, forwarding fallback text', async () => {
    const primary = provider({ err: httpError(401) });
    const fallback = provider({
      res: { content: [{ type: 'text', text: 'from-openai' }], stop_reason: 'end_turn' },
      emit: 'from-openai',
    });
    const onFallback = vi.fn();
    const wrapped = createFallbackStreaming(primary.p, () => fallback.p, { onFallback });

    const seen: string[] = [];
    const turn = wrapped.streamMessage(REQ);
    turn.onText((d) => seen.push(d));
    const res = await turn.finalMessage();

    expect(res.content).toEqual([{ type: 'text', text: 'from-openai' }]);
    expect(seen).toEqual(['from-openai']);
    expect(fallback.calls()).toBe(1);
    expect(onFallback).toHaveBeenCalledOnce();
  });

  it('rethrows a non-retryable error without falling back', async () => {
    const primary = provider({ err: httpError(400) });
    const makeFallback = vi.fn(() => provider({}).p);
    const wrapped = createFallbackStreaming(primary.p, makeFallback);
    await expect(wrapped.streamMessage(REQ).finalMessage()).rejects.toThrow('http 400');
    expect(makeFallback).not.toHaveBeenCalled();
  });

  it('does NOT fall back once the primary has streamed text (would duplicate)', async () => {
    const primary = provider({ err: httpError(500), emit: 'half' });
    const makeFallback = vi.fn(() => provider({}).p);
    const wrapped = createFallbackStreaming(primary.p, makeFallback);
    const seen: string[] = [];
    const turn = wrapped.streamMessage(REQ);
    turn.onText((d) => seen.push(d));
    await expect(turn.finalMessage()).rejects.toThrow('http 500');
    expect(seen).toEqual(['half']);
    expect(makeFallback).not.toHaveBeenCalled();
  });
});
