import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getEnvMock } = vi.hoisted(() => ({ getEnvMock: vi.fn() }));
vi.mock('@/lib/env', () => ({ getEnv: getEnvMock }));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  GEMINI_CHAT_URL,
  GeminiError,
  GeminiNotConfiguredError,
  GeminiRefusedError,
  GeminiUnusableReplyError,
  completeStructured,
  finishReasonCode,
} from '../client';
import { costMicros } from '@/lib/ai-credit/pricing';

function reply(text: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    model: 'gemini-3.8-flash-001',
    choices: [{ finish_reason: 'stop', message: { content: text } }],
    usage: { prompt_tokens: 1200, completion_tokens: 40 },
    ...extra,
  });
}

function request() {
  return {
    model: 'gemini-3.8-flash',
    content: [{ type: 'text' as const, text: 'hi' }],
    schemaName: 'clip_reading',
    schema: { type: 'object' },
    generation: { reasoning_effort: 'low' as const, max_tokens: 8192 },
    timeoutMs: 5000,
  };
}

function cutOffResponse(status: number): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (sent) {
          controller.error(new TypeError('connection lost'));
        } else {
          controller.enqueue(new TextEncoder().encode('{"model":"gemini-3.8-flash-001",'));
          sent = true;
        }
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status });
}

beforeEach(() => {
  vi.clearAllMocks();
  getEnvMock.mockReturnValue({ GEMINI_API_KEY: 'AQ.test-key-1234567890' });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('finishReasonCode', () => {
  it.each([
    ['length', 'length'],
    ['content_filter', 'content_filter'],
    ['a'.repeat(32), 'a'.repeat(32)],
    ['a'.repeat(33), 'other'],
    ['Weird Value!', 'other'],
    ['length\n', 'other'],
    ['', 'other'],
    [12, 'other'],
    [{ reason: 'length' }, 'other'],
    [undefined, null],
    [null, null],
  ])('bounds provider finish reason %j to %j', (value, expected) => {
    expect(finishReasonCode(value)).toBe(expected);
  });
});

describe('completeStructured', () => {
  it('refuses to run without a key', async () => {
    getEnvMock.mockReturnValue({});
    await expect(completeStructured(request(), { fetchImpl: vi.fn() })).rejects.toThrow(
      GeminiNotConfiguredError,
    );
  });

  it('sends the structured-output request and returns text, model and usage', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(reply('{"movements":[]}'), { status: 200 }));
    const result = await completeStructured(request(), { fetchImpl });
    expect(result).toEqual({
      text: '{"movements":[]}',
      model: 'gemini-3.8-flash-001',
      usage: { input_tokens: 1200, output_tokens: 40 },
      thinkingTokens: null,
      promptTokens: 1200,
      completionTokens: 40,
      attempts: 1,
    });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(GEMINI_CHAT_URL);
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer AQ.test-key-1234567890');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.model).toBe('gemini-3.8-flash');
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
    expect(body.reasoning_effort).toBe('low');
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'clip_reading', strict: true, schema: { type: 'object' } },
    });
  });

  it('retries a transient status and gives up after three attempts', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(new Response(reply('{}'), { status: 200 }));
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(completeStructured(request(), { fetchImpl, sleep })).resolves.toMatchObject({
      text: '{}',
      attempts: 2,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);

    const alwaysBusy = vi
      .fn()
      .mockImplementation(() => Promise.resolve(new Response('busy', { status: 429 })));
    await expect(completeStructured(request(), { fetchImpl: alwaysBusy, sleep })).rejects.toThrow(
      GeminiError,
    );
    expect(alwaysBusy).toHaveBeenCalledTimes(3);
  });

  it.each([400, 401, 402, 403, 404])(
    'reports provider status %i as a refusal, once, without retrying',
    async (status) => {
      const fetchImpl = vi
        .fn()
        .mockImplementation(() => Promise.resolve(new Response('refused', { status })));
      const completion = completeStructured(request(), { fetchImpl });
      await expect(completion).rejects.toBeInstanceOf(GeminiRefusedError);
      await expect(completion).rejects.toMatchObject({ name: 'GeminiRefusedError', status });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps other non-retried statuses as a plain provider failure', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('too big', { status: 413 }));
    const completion = completeStructured(request(), { fetchImpl });
    await expect(completion).rejects.toMatchObject({ name: 'GeminiError', status: 413 });
    await expect(completion).rejects.not.toBeInstanceOf(GeminiRefusedError);
  });

  it('marks a 200 body cut off by its deadline as billed and never retries', async () => {
    vi.useFakeTimers();
    let finishBody: ReturnType<typeof setTimeout>;
    const cancel = vi.fn(() => clearTimeout(finishBody));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        finishBody = setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(reply('{}')));
          controller.close();
        }, 80);
      },
      cancel,
    });
    const fetchImpl = vi.fn().mockResolvedValue(new Response(body));
    const completion = completeStructured({ ...request(), timeoutMs: 20 }, { fetchImpl });
    const assertion = expect(completion).rejects.toMatchObject({
      name: 'GeminiUnusableReplyError',
      reason: 'body_cut_off',
      status: 200,
      model: 'gemini-3.8-flash',
      usage: undefined,
      thinkingTokens: null,
      promptTokens: null,
      completionTokens: null,
      attempts: 1,
    });

    await Promise.all([assertion, vi.advanceTimersByTimeAsync(80)]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('marks a 200 body disconnected after its first chunk as billed and never retries', async () => {
    const fetchImpl = vi.fn().mockImplementation(() => Promise.resolve(cutOffResponse(200)));
    const sleep = vi.fn().mockResolvedValue(undefined);
    const completion = completeStructured(request(), { fetchImpl, sleep });
    await expect(completion).rejects.toBeInstanceOf(GeminiUnusableReplyError);
    await expect(completion).rejects.toMatchObject({
      message: 'gemini reply was cut off before it was read',
      reason: 'body_cut_off',
      status: 200,
      model: 'gemini-3.8-flash',
      usage: undefined,
      thinkingTokens: null,
      promptTokens: null,
      completionTokens: null,
      attempts: 1,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('keeps retrying a non-200 body failure followed by network failures', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(cutOffResponse(503))
      .mockRejectedValue(new TypeError('fetch failed'));
    const sleep = vi.fn().mockResolvedValue(undefined);
    const completion = completeStructured(request(), { fetchImpl, sleep });
    await expect(completion).rejects.toMatchObject({
      name: 'GeminiError',
      message: 'gemini request did not complete',
      status: null,
    });
    await expect(completion).rejects.not.toBeInstanceOf(GeminiUnusableReplyError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('does not send a retry when backoff consumes the remaining deadline', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(new Response(reply('{}')));
    const completion = completeStructured({ ...request(), timeoutMs: 1000 }, { fetchImpl });
    const assertion = expect(completion).rejects.toThrow('gemini request timed out');

    await Promise.all([assertion, vi.advanceTimersByTimeAsync(1000)]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('keeps the original deadline when a retry starts after backoff', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockImplementationOnce(() => {
        let finishBody: ReturnType<typeof setTimeout>;
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                finishBody = setTimeout(() => {
                  controller.enqueue(new TextEncoder().encode(reply('{}')));
                  controller.close();
                }, 1000);
              },
              cancel() {
                clearTimeout(finishBody);
              },
            }),
          ),
        );
      });
    const completion = completeStructured({ ...request(), timeoutMs: 2500 }, { fetchImpl });
    const assertion = expect(completion).rejects.toMatchObject({
      name: 'GeminiUnusableReplyError',
      reason: 'body_cut_off',
      usage: undefined,
      thinkingTokens: null,
      // The 503 before it counts: the attempt that was cut off is the second.
      attempts: 2,
    });

    await Promise.all([assertion, vi.advanceTimersByTimeAsync(3000)]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('enforces the byte limit while reading and cancels an oversized response', async () => {
    const cancel = vi.fn();
    let sent = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (sent) {
            controller.close();
          } else {
            // Below the old character limit, but above one MiB on the wire.
            controller.enqueue(new TextEncoder().encode(reply('é'.repeat(600_000))));
            sent = true;
          }
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const fetchImpl = vi.fn().mockResolvedValue(new Response(body));

    const completion = completeStructured(request(), { fetchImpl }).then(() => undefined);
    // Google answered 200 and billed it, but the bounded read never reached the
    // usage block at the end of the body: the cost is unknown, not zero.
    await expect(completion).rejects.toBeInstanceOf(GeminiUnusableReplyError);
    await expect(completion).rejects.toMatchObject({
      message: 'gemini response exceeded its limit',
      status: 200,
      reason: 'too_large',
      model: 'gemini-3.8-flash',
      usage: undefined,
      promptTokens: null,
      completionTokens: null,
      attempts: 1,
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('judges an oversized error body by its status, never as a billed reply', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response('x'.repeat(1024 * 1024 + 1), { status: 400 }));
    const completion = completeStructured(request(), { fetchImpl });
    await expect(completion).rejects.toBeInstanceOf(GeminiRefusedError);
    await expect(completion).rejects.toMatchObject({ status: 400 });
  });

  it('preserves UTF-8 text split across response chunks', async () => {
    const bytes = new TextEncoder().encode(reply('Crème'));
    const split = bytes.indexOf(0xc3) + 1;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.close();
      },
    });
    const fetchImpl = vi.fn().mockResolvedValue(new Response(body));

    await expect(completeStructured(request(), { fetchImpl })).resolves.toMatchObject({
      text: 'Crème',
      usage: { input_tokens: 1200, output_tokens: 40 },
    });
  });

  it.each(['length', 'content_filter'])(
    'carries the billed usage of a reply that stopped early (%s), and never retries it',
    async (finishReason) => {
      const fetchImpl = vi.fn().mockResolvedValue(
        new Response(
          reply('{"mov', {
            choices: [{ finish_reason: finishReason, message: { content: '{"mov' } }],
            usage: { prompt_tokens: 30000, completion_tokens: 8192, total_tokens: 38192 },
          }),
          { status: 200 },
        ),
      );
      const completion = completeStructured(request(), { fetchImpl });
      await expect(completion).rejects.toBeInstanceOf(GeminiUnusableReplyError);
      await expect(completion).rejects.toBeInstanceOf(GeminiError);
      await expect(completion).rejects.toMatchObject({
        message: `gemini stopped early (${finishReason})`,
        status: 200,
        reason: 'stopped_early',
        finishReason,
        model: 'gemini-3.8-flash-001',
        usage: { input_tokens: 30000, output_tokens: 8192 },
        thinkingTokens: 0,
        promptTokens: 30000,
        completionTokens: 8192,
        attempts: 1,
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['Weird Value!', 'other', 'other'],
    [undefined, null, 'unknown'],
  ])('keeps stopped-reply diagnostics safe for finish reason %j', async (value, code, label) => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response(
          reply('{', { choices: [{ finish_reason: value, message: { content: '{' } }] }),
          { status: 200 },
        ),
      );
    await expect(completeStructured(request(), { fetchImpl })).rejects.toMatchObject({
      reason: 'stopped_early',
      finishReason: code,
      message: `gemini stopped early (${label})`,
      attempts: 1,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('counts transient attempts before a billed unusable reply', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(new Response(reply('{}', { choices: [] }), { status: 200 }));
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(completeStructured(request(), { fetchImpl, sleep })).rejects.toMatchObject({
      reason: 'no_text',
      attempts: 2,
      promptTokens: 1200,
      completionTokens: 40,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no choice', { choices: [] }],
    [
      'two choices',
      {
        choices: [
          { finish_reason: 'stop', message: { content: '{}' } },
          { finish_reason: 'stop', message: { content: '{}' } },
        ],
      },
    ],
    [
      'a tool call',
      { choices: [{ finish_reason: 'stop', message: { content: '{}', tool_calls: [{}] } }] },
    ],
    ['non-text content', { choices: [{ finish_reason: 'stop', message: { content: [] } }] }],
  ])('carries the billed usage of a reply with %s', async (_label, extra) => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(reply('{}', extra), { status: 200 }));
    await expect(completeStructured(request(), { fetchImpl })).rejects.toMatchObject({
      name: 'GeminiUnusableReplyError',
      reason: 'no_text',
      usage: { input_tokens: 1200, output_tokens: 40 },
      finishReason: null,
      promptTokens: 1200,
      completionTokens: 40,
      attempts: 1,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('marks an unreadable 200 body as billed with unknown usage', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{not json', { status: 200 }));
    await expect(completeStructured(request(), { fetchImpl })).rejects.toMatchObject({
      name: 'GeminiUnusableReplyError',
      reason: 'unreadable',
      model: 'gemini-3.8-flash',
      usage: undefined,
      thinkingTokens: null,
      promptTokens: null,
      completionTokens: null,
      attempts: 1,
    });
  });

  it('carries the billed usage of a reply that finished arriving after the deadline', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn().mockImplementation(() => {
      // The body is complete, but the wall clock passed the deadline while it came.
      vi.setSystemTime(Date.now() + 6000);
      return Promise.resolve(new Response(reply('{"movements":[]}'), { status: 200 }));
    });
    await expect(completeStructured(request(), { fetchImpl })).rejects.toMatchObject({
      name: 'GeminiUnusableReplyError',
      reason: 'late',
      model: 'gemini-3.8-flash-001',
      usage: { input_tokens: 1200, output_tokens: 40 },
      promptTokens: 1200,
      completionTokens: 40,
      attempts: 1,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('reports a reply with no usage block as unknown usage, never as zero', async () => {
    const body = JSON.stringify({
      model: 'gemini-3.8-flash-001',
      choices: [{ finish_reason: 'stop', message: { content: '{"movements":[]}' } }],
    });
    const fetchImpl = vi.fn().mockResolvedValue(new Response(body, { status: 200 }));
    const result = await completeStructured(request(), { fetchImpl });
    expect(result.usage).toBeUndefined();
    expect(result.thinkingTokens).toBeNull();
    expect(result.promptTokens).toBeNull();
    expect(result.completionTokens).toBeNull();
    expect(result.attempts).toBe(1);

    const stopped = JSON.stringify({
      model: 'gemini-3.8-flash-001',
      choices: [{ finish_reason: 'length', message: { content: '{' } }],
    });
    const unusable = vi.fn().mockResolvedValue(new Response(stopped, { status: 200 }));
    await expect(completeStructured(request(), { fetchImpl: unusable })).rejects.toMatchObject({
      name: 'GeminiUnusableReplyError',
      usage: undefined,
      promptTokens: null,
      completionTokens: null,
      attempts: 1,
    });
  });

  it('bills thinking tokens as output and keeps them as a breakdown (X-5)', async () => {
    // Counts from one production-policy read: 816 tokens appear only in total_tokens.
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        reply('{"movements":[]}', {
          usage: { prompt_tokens: 37704, completion_tokens: 10, total_tokens: 38530 },
        }),
        { status: 200 },
      ),
    );
    const result = await completeStructured(request(), { fetchImpl });
    expect(result.usage).toEqual({ input_tokens: 37704, output_tokens: 826 });
    expect(result.thinkingTokens).toBe(816);
    expect(result.promptTokens).toBe(37704);
    expect(result.completionTokens).toBe(10);
    // At the configured 2026 prices: 28,278 input + 3,097.5 output micros.
    getEnvMock.mockReturnValue({
      GEMINI_PRICE_INPUT_MICROS_PER_MTOK: 750_000,
      GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: 3_750_000,
    });
    expect(costMicros(result.model, result.usage)).toBe(31_376);
  });

  async function usageOf(usage: Record<string, unknown>) {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(reply('{"movements":[]}', { usage }), { status: 200 }));
    return completeStructured(request(), { fetchImpl });
  }

  it.each([
    [
      'a completion that already includes reasoning',
      { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      50,
      0,
    ],
    [
      'a total below prompt plus completion',
      { prompt_tokens: 37704, completion_tokens: 10, total_tokens: 37000 },
      10,
      null,
    ],
    ['no total', { prompt_tokens: 37704, completion_tokens: 10 }, 10, null],
    [
      'no total beside reasoning details, which are never added',
      {
        prompt_tokens: 37704,
        completion_tokens: 10,
        completion_tokens_details: { reasoning_tokens: 816 },
      },
      10,
      null,
    ],
    [
      'a total beside reasoning details, which are not added on top',
      {
        prompt_tokens: 37704,
        completion_tokens: 10,
        total_tokens: 38530,
        completion_tokens_details: { reasoning_tokens: 816 },
      },
      826,
      816,
    ],
    [
      'a fractional total',
      { prompt_tokens: 37704, completion_tokens: 10, total_tokens: 38530.5 },
      10,
      null,
    ],
    [
      'a negative prompt count',
      { prompt_tokens: -1, completion_tokens: 10, total_tokens: 38530 },
      10,
      null,
    ],
    [
      'a string total',
      { prompt_tokens: 37704, completion_tokens: 10, total_tokens: '38530' },
      10,
      null,
    ],
  ])('bills the evidenced output for %s', async (_label, usage, output, thinking) => {
    const result = await usageOf(usage);
    expect(result.usage?.output_tokens).toBe(output);
    expect(result.thinkingTokens).toBe(thinking);
    expect(result.completionTokens).toBe(usage.completion_tokens);
  });

  it('never invents output when completion is missing, whatever the total says', async () => {
    const result = await usageOf({ prompt_tokens: 37704, total_tokens: 38530 });
    expect(result.usage).toEqual({ input_tokens: 37704, output_tokens: undefined });
    expect(result.thinkingTokens).toBeNull();
  });

  it('bills the thinking of a reply that stopped early by the same rule', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        reply('{"mov', {
          choices: [{ finish_reason: 'length', message: { content: '{"mov' } }],
          usage: { prompt_tokens: 30000, completion_tokens: 8000, total_tokens: 38192 },
        }),
        { status: 200 },
      ),
    );
    await expect(completeStructured(request(), { fetchImpl })).rejects.toMatchObject({
      name: 'GeminiUnusableReplyError',
      reason: 'stopped_early',
      usage: { input_tokens: 30000, output_tokens: 8192 },
      thinkingTokens: 192,
      promptTokens: 30000,
      completionTokens: 8000,
    });
  });

  it('turns a network failure into a GeminiError after retrying', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(completeStructured(request(), { fetchImpl, sleep })).rejects.toThrow(
      /did not complete/,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});
