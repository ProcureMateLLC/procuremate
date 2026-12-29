import { describe, it, expect, vi, afterEach } from 'vitest';
import type { AnthropicMessage, MessageRequest } from '../anthropic-stream';
import {
  toOpenAIMessages,
  toOpenAITools,
  toOpenAIRequestBody,
  applyChunk,
  assembleResponse,
  newAccumulator,
  createStreamingOpenAI,
} from '../openai-stream';

const sys: MessageRequest['system'] = [{ type: 'text', text: 'You are Argus.' }];

describe('toOpenAIMessages', () => {
  it('prepends the system prefix as a system message', () => {
    const out = toOpenAIMessages(sys, []);
    expect(out).toEqual([{ role: 'system', content: 'You are Argus.' }]);
  });

  it('translates an assistant tool_use into OpenAI tool_calls (JSON-stringified args)', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool_use', id: 'call_1', name: 'list-low-stock', input: { a: 1 } },
        ],
      },
    ];
    const out = toOpenAIMessages([], messages);
    expect(out).toEqual([
      {
        role: 'assistant',
        content: 'Checking.',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'list-low-stock', arguments: '{"a":1}' },
          },
        ],
      },
    ]);
  });

  it('turns each user tool_result into its own tool message keyed by tool_use_id', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: '{"items":[]}' },
          { type: 'tool_result', tool_use_id: 'call_2', content: '{"ok":true}' },
        ],
      },
    ];
    const out = toOpenAIMessages([], messages);
    expect(out).toEqual([
      { role: 'tool', tool_call_id: 'call_1', content: '{"items":[]}' },
      { role: 'tool', tool_call_id: 'call_2', content: '{"ok":true}' },
    ]);
  });

  it('collapses a text-only user turn to a plain string', () => {
    const out = toOpenAIMessages([], [{ role: 'user', content: 'what is low?' }]);
    expect(out).toEqual([{ role: 'user', content: 'what is low?' }]);
  });

  it('maps an image block to an image_url data URL', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          { type: 'text', text: 'what is this' },
        ],
      },
    ];
    const out = toOpenAIMessages([], messages);
    expect(out[0]).toEqual({
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        { type: 'text', text: 'what is this' },
      ],
    });
  });

  it('degrades a PDF document block to a text note (OpenAI cannot read PDFs)', () => {
    const messages: AnthropicMessage[] = [
      {
        role: 'user',
        content: [
          {
            type: 'document',
            source: { type: 'base64', media_type: 'application/pdf', data: 'JVBER' },
          },
        ],
      },
    ];
    const out = toOpenAIMessages([], messages);
    expect(out).toEqual([
      {
        role: 'user',
        content: '[A PDF was attached, but the fallback provider cannot read PDFs.]',
      },
    ]);
  });
});

describe('toOpenAITools', () => {
  it('maps Anthropic input_schema tools to OpenAI function tools', () => {
    const tools = [
      {
        name: 'list-low-stock',
        description: 'list low',
        input_schema: { type: 'object', properties: {} },
      },
    ];
    expect(toOpenAITools(tools)).toEqual([
      {
        type: 'function',
        function: {
          name: 'list-low-stock',
          description: 'list low',
          parameters: { type: 'object', properties: {} },
        },
      },
    ]);
  });
});

describe('toOpenAIRequestBody', () => {
  it('sets streaming + usage and only includes tools when present', () => {
    const req: MessageRequest = {
      model: 'claude-x',
      max_tokens: 4096,
      system: sys,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      metadata: { user_id: 'web:mate-chat' },
    };
    const body = toOpenAIRequestBody(req, 'gpt-4o');
    expect(body.model).toBe('gpt-4o');
    // GPT-5-family chat models reject `max_tokens` outright; the newer name is
    // accepted by every current chat model.
    expect(body.max_completion_tokens).toBe(4096);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.tools).toBeUndefined();

    const withTools = toOpenAIRequestBody(
      { ...req, tools: [{ name: 't', description: 'd', input_schema: {} }] },
      'gpt-4o',
    );
    expect(Array.isArray(withTools.tools)).toBe(true);
  });
});

describe('streaming assembly', () => {
  it('accumulates text deltas and fires onText for each', () => {
    const acc = newAccumulator();
    const seen: string[] = [];
    applyChunk(acc, { choices: [{ delta: { content: 'Hel' } }] }, (d) => seen.push(d));
    applyChunk(acc, { choices: [{ delta: { content: 'lo' } }] }, (d) => seen.push(d));
    expect(acc.text).toBe('Hello');
    expect(seen).toEqual(['Hel', 'lo']);
  });

  it('assembles a tool_call whose id/name/arguments arrive across chunks', () => {
    const acc = newAccumulator();
    const noop = () => {
      /* text sink not needed here */
    };
    applyChunk(
      acc,
      {
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'call_9', function: { name: 'timeline-activity' } }],
            },
          },
        ],
      },
      noop,
    );
    applyChunk(
      acc,
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"days":' } }] } }] },
      noop,
    );
    applyChunk(
      acc,
      {
        choices: [
          {
            delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] },
            finish_reason: 'tool_calls',
          },
        ],
      },
      noop,
    );
    applyChunk(acc, { usage: { prompt_tokens: 12, completion_tokens: 3 } }, noop);

    const res = assembleResponse(acc, 'gpt-4o');
    expect(res.stop_reason).toBe('tool_use');
    expect(res.content).toEqual([
      { type: 'tool_use', id: 'call_9', name: 'timeline-activity', input: { days: 1 } },
    ]);
    expect(res.usage).toEqual({ input_tokens: 12, output_tokens: 3 });
  });

  it('maps finish reasons and defaults malformed tool args to {}', () => {
    const stopAcc = newAccumulator();
    applyChunk(
      stopAcc,
      { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] },
      () => {
        /* text sink not needed here */
      },
    );
    expect(assembleResponse(stopAcc, 'gpt-4o').stop_reason).toBe('end_turn');

    const lenAcc = newAccumulator();
    applyChunk(lenAcc, { choices: [{ delta: { content: 'x' }, finish_reason: 'length' }] }, () => {
      /* text sink not needed here */
    });
    expect(assembleResponse(lenAcc, 'gpt-4o').stop_reason).toBe('max_tokens');

    const badAcc = newAccumulator();
    applyChunk(
      badAcc,
      {
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'c', function: { name: 'x', arguments: '{bad' } }],
            },
          },
        ],
      },
      () => {
        /* text sink not needed here */
      },
    );
    const res = assembleResponse(badAcc, 'gpt-4o');
    expect(res.content).toEqual([{ type: 'tool_use', id: 'c', name: 'x', input: {} }]);
  });
});

// createStreamingOpenAI — the IO shell (fetch + hand-rolled SSE parser). Mocks
// fetch to feed raw SSE frames, including multi-read chunk boundaries.
describe('createStreamingOpenAI', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(chunks: string[], opts?: { ok?: boolean; status?: number; text?: string }) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        for (const c of chunks) controller.enqueue(enc.encode(c));
        controller.close();
      },
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: opts?.ok ?? true,
      status: opts?.status ?? 200,
      body: opts?.ok === false ? null : stream,
      text: () => Promise.resolve(opts?.text ?? ''),
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  const req: MessageRequest = {
    model: 'x',
    max_tokens: 16,
    system: [],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  };

  function run() {
    return createStreamingOpenAI({ apiKey: 'k', model: 'gpt-4o' }).streamMessage(req);
  }

  it('streams text deltas and assembles them into a text block', async () => {
    stubFetch([
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n',
      'data: {"choices":[{"delta":{"content":"lo"}}]}\n',
      'data: [DONE]\n',
    ]);
    const turn = run();
    let streamed = '';
    turn.onText((d) => (streamed += d));
    const res = await turn.finalMessage();
    expect(streamed).toBe('Hello');
    expect(res.content).toEqual([{ type: 'text', text: 'Hello' }]);
  });

  it('reassembles a JSON frame split across two reader reads', async () => {
    // The object is split BEFORE its terminating newline, so the parser must
    // buffer across reads rather than drop the partial line.
    stubFetch(['data: {"choices":[{"delta":{"content":"Hi', '"}}]}\ndata: [DONE]\n']);
    const turn = run();
    let streamed = '';
    turn.onText((d) => (streamed += d));
    const res = await turn.finalMessage();
    expect(streamed).toBe('Hi');
    expect(res.content).toEqual([{ type: 'text', text: 'Hi' }]);
  });

  it('throws on an error frame emitted mid-stream (not a silent blank reply)', async () => {
    stubFetch([
      'data: {"choices":[{"delta":{"content":"partial"}}]}\n',
      'data: {"error":{"message":"content filtered","code":"content_filter"}}\n',
    ]);
    const turn = run();
    turn.onText(() => {
      /* consume */
    });
    await expect(turn.finalMessage()).rejects.toThrow(/content filtered/);
  });

  it('throws with the HTTP status attached on a non-OK response', async () => {
    stubFetch([], { ok: false, status: 429, text: 'rate limited' });
    const turn = run();
    turn.onText(() => {
      /* consume */
    });
    await expect(turn.finalMessage()).rejects.toMatchObject({ status: 429 });
  });
});

describe('assembleResponse — provider attribution for metering', () => {
  it('reports the OpenAI model and provider that actually served the turn', () => {
    // Regression: the chat loop metered the Anthropic model the router asked
    // for, so a turn the fallback handed to OpenAI was billed at Sonnet rates
    // and written to ai_call_log as provider='anthropic'.
    const swallow = () => {
      /* text deltas are irrelevant here */
    };
    const acc = newAccumulator();
    applyChunk(
      acc,
      {
        choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      },
      swallow,
    );
    const res = assembleResponse(acc, 'gpt-4o-mini');
    expect(res.provider).toBe('openai');
    expect(res.model).toBe('gpt-4o-mini');
  });
});
