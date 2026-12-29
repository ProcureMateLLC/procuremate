import { describe, it, expect, vi } from 'vitest';
import { runChatTurn } from '../loop';
import type { ToolCallInput, ToolResult, LoopEvent } from '../types';
import type {
  AnthropicBlock,
  StreamingAnthropic,
  AnthropicResponse,
  MessageRequest,
  ToolResultBlock,
} from '../anthropic-stream';

function fakeStreaming(
  responses: AnthropicResponse[],
  requests?: MessageRequest[],
): StreamingAnthropic {
  let i = 0;
  return {
    streamMessage(req) {
      requests?.push(req);
      const response = responses[i++]!;
      let cb: ((d: string) => void) | null = null;
      return {
        onText(fn) {
          cb = fn;
        },
        finalMessage() {
          const t = response.content.find((b) => b.type === 'text') as { text: string } | undefined;
          if (t && cb) cb(t.text);
          return Promise.resolve(response);
        },
      };
    },
  };
}

const TEXT_BLOCK = (text: string) => ({ type: 'text' as const, text });
const TOOL_USE_BLOCK = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'tool_use' as const,
  id,
  name,
  input,
});

// One reply of two parallel calls that both fail: one returns an error, the
// other throws.
const failingBatch = (n: number): AnthropicResponse => ({
  content: [
    TOOL_USE_BLOCK(`tu_${n}a`, 'snooze-rec', { recId: 'r-x' }),
    TOOL_USE_BLOCK(`tu_${n}b`, 'dismiss-rec', { recId: 'r-y' }),
  ],
  stop_reason: 'tool_use',
});
const failingDispatch = () =>
  vi
    .fn()
    .mockImplementation((call: ToolCallInput): Promise<ToolResult> =>
      call.name === 'snooze-rec'
        ? Promise.resolve({ kind: 'error', error: 'not found' })
        : Promise.reject(new Error('boom')),
    );

describe('runChatTurn', () => {
  it('returns final text when Claude responds with text only on iter 1', async () => {
    const anthropic = fakeStreaming([{ content: [TEXT_BLOCK('Hello!')], stop_reason: 'end_turn' }]);
    const result = await runChatTurn(
      { anthropic, meter: { orgId: 'org-test' }, dispatchTool: vi.fn() },
      { systemPrompt: 'sys', userMessage: 'hi', maxIterations: 8 },
    );
    expect(result.finalText).toBe('Hello!');
    expect(result.proposal).toBeUndefined();
  });

  it('prepends history before the current user message', async () => {
    let capturedMessages: unknown[] = [];
    const anthropic: StreamingAnthropic = {
      streamMessage(req) {
        capturedMessages = req.messages;
        const response: AnthropicResponse = {
          content: [TEXT_BLOCK('Yes — done.')],
          stop_reason: 'end_turn',
        };
        return {
          onText(_fn) {
            /* no-op */
          },
          finalMessage: () => Promise.resolve(response),
        };
      },
    };
    await runChatTurn(
      { anthropic, meter: { orgId: 'org-test' }, dispatchTool: vi.fn() },
      {
        systemPrompt: 'sys',
        userMessage: 'yes, confirm it',
        history: [
          { role: 'user', content: 'review invoice X' },
          { role: 'assistant', content: "Here's the summary..." },
        ],
        maxIterations: 8,
      },
    );
    const sentMessages = capturedMessages;
    // Every message is rendered as a block array (byte-stable across turns so
    // the cross-turn cache breakpoint can match); the current user turn carries
    // the cross-turn 1h breakpoint.
    expect(sentMessages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'review invoice X' }] },
      { role: 'assistant', content: [{ type: 'text', text: "Here's the summary..." }] },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'yes, confirm it',
            cache_control: { type: 'ephemeral', ttl: '1h' },
          },
        ],
      },
    ]);
  });

  it('merges the new user message into a trailing user history turn', async () => {
    let capturedMessages: unknown[] = [];
    const anthropic: StreamingAnthropic = {
      streamMessage(req) {
        capturedMessages = req.messages;
        const response: AnthropicResponse = {
          content: [TEXT_BLOCK('ok')],
          stop_reason: 'end_turn',
        };
        return {
          onText(_fn) {
            /* no-op */
          },
          finalMessage: () => Promise.resolve(response),
        };
      },
    };
    await runChatTurn(
      { anthropic, meter: { orgId: 'org-test' }, dispatchTool: vi.fn() },
      {
        systemPrompt: 'sys',
        userMessage: 'and also gauze',
        history: [{ role: 'user', content: 'add bandages' }],
        maxIterations: 8,
      },
    );
    const sentMessages = capturedMessages;
    // No two consecutive user turns — merged into one text block. Carries the
    // cross-turn 1h cache breakpoint as the current (and only) user turn.
    expect(sentMessages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'add bandages\n\nand also gauze',
            cache_control: { type: 'ephemeral', ttl: '1h' },
          },
        ],
      },
    ]);
  });

  it('runs a read then returns final text with readSummary', async () => {
    const dispatchTool = vi.fn().mockImplementation((call: ToolCallInput): Promise<ToolResult> => {
      if (call.name === 'list-low-stock') {
        return Promise.resolve({
          kind: 'read',
          data: { items: [{ id: 'i-1' }] },
          resultCount: 1,
        });
      }
      return Promise.reject(new Error('unknown tool'));
    });
    const anthropic = fakeStreaming([
      {
        content: [TOOL_USE_BLOCK('tu_1', 'list-low-stock', {})],
        stop_reason: 'tool_use',
      },
      { content: [TEXT_BLOCK('You have 1 low-stock item.')], stop_reason: 'end_turn' },
    ]);
    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'low stock?', maxIterations: 8 },
    );
    expect(result.finalText).toBe('You have 1 low-stock item.');
    expect(result.readSummary).toEqual([{ tool: 'list-low-stock', resultCount: 1 }]);
    expect(result.proposal).toBeUndefined();
  });

  it('captures a write proposal and runs ONE final no-tools call for explainer', async () => {
    const dispatchTool = vi.fn().mockImplementation((call: ToolCallInput): Promise<ToolResult> => {
      if (call.name === 'list-active-recs') {
        return Promise.resolve({
          kind: 'read',
          data: { items: [{ recId: 'r-1', humanLabel: 'Bandages — Acme' }] },
          resultCount: 1,
        });
      }
      if (call.name === 'snooze-rec') {
        return Promise.resolve({
          kind: 'write',
          proposal: {
            tool: 'snooze-rec',
            recId: 'r-1',
            humanLabel: 'Bandages — Acme',
            until: '2026-06-01T00:00:00Z',
          },
        });
      }
      return Promise.reject(new Error('unknown tool'));
    });
    let streamMessageCallCount = 0;
    const anthropic: StreamingAnthropic = fakeStreaming([
      {
        content: [TOOL_USE_BLOCK('tu_1', 'list-active-recs', {})],
        stop_reason: 'tool_use',
      },
      {
        content: [
          TEXT_BLOCK("I'll snooze the bandages rec for 2 weeks."),
          TOOL_USE_BLOCK('tu_2', 'snooze-rec', { recId: 'r-1', until: '2026-06-01T00:00:00Z' }),
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [TEXT_BLOCK('Confirm to snooze for 2 weeks.')],
        stop_reason: 'end_turn',
      },
    ]);
    const countingAnthropic: StreamingAnthropic = {
      streamMessage(req, signal) {
        streamMessageCallCount++;
        return anthropic.streamMessage(req, signal);
      },
    };
    const events: LoopEvent[] = [];
    const result = await runChatTurn(
      { anthropic: countingAnthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'snooze bandages', maxIterations: 8 },
      (e) => events.push(e),
    );
    expect(result.proposal?.tool).toBe('snooze-rec');
    expect(result.finalText).toMatch(/Confirm/);
    // 3 Claude calls: initial → tool_use #2 → final explainer (no tools)
    expect(streamMessageCallCount).toBe(3);
    // The proposal event fires (after the explainer) carrying the staged write.
    expect(events).toContainEqual({
      type: 'proposal',
      proposal: expect.objectContaining({ tool: 'snooze-rec' }),
    });
  });

  it('stages only the FIRST write when Claude emits two writes in one response', async () => {
    const dispatchTool = vi.fn().mockImplementation((call: ToolCallInput): Promise<ToolResult> => {
      if (call.name === 'snooze-rec') {
        return Promise.resolve({
          kind: 'write',
          proposal: {
            tool: 'snooze-rec',
            recId: 'r-1',
            humanLabel: 'Bandages',
            until: '2026-06-01T00:00:00Z',
          },
        });
      }
      if (call.name === 'dismiss-rec') {
        return Promise.resolve({
          kind: 'write',
          proposal: { tool: 'dismiss-rec', recId: 'r-2', humanLabel: 'Gauze' },
        });
      }
      return Promise.reject(new Error('unknown tool'));
    });

    // We need to capture the explainer call messages. Use a custom anthropic
    // that wraps fakeStreaming but captures the second call's request.
    const responses: AnthropicResponse[] = [
      {
        content: [
          TOOL_USE_BLOCK('tu_1', 'snooze-rec', { recId: 'r-1', until: '2026-06-01T00:00:00Z' }),
          TOOL_USE_BLOCK('tu_2', 'dismiss-rec', { recId: 'r-2' }),
        ],
        stop_reason: 'tool_use',
      },
      { content: [TEXT_BLOCK('Confirm to snooze.')], stop_reason: 'end_turn' },
    ];
    let callIndex = 0;
    let explainerCallMessages: { role: string; content: unknown }[] | null = null;
    const anthropic: StreamingAnthropic = {
      streamMessage(req) {
        const idx = callIndex++;
        if (idx === 1) {
          explainerCallMessages = req.messages;
        }
        const response = responses[idx]!;
        return {
          onText(_fn) {
            /* no-op */
          },
          finalMessage: () => Promise.resolve(response),
        };
      },
    };

    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'snooze bandages and dismiss gauze', maxIterations: 8 },
    );

    // The first write wins; the second must NOT overwrite it.
    expect(result.proposal?.tool).toBe('snooze-rec');

    // The second write was rejected back to Claude as an error tool_result.
    if (!explainerCallMessages) throw new Error('expected explainer call');
    const capturedExplainerMessages = explainerCallMessages as {
      role: string;
      content: unknown;
    }[];
    const lastMsg = capturedExplainerMessages[capturedExplainerMessages.length - 1];
    const blocks = lastMsg!.content as { type: string; tool_use_id?: string; is_error?: boolean }[];
    const rejected = blocks.find((b) => b.tool_use_id === 'tu_2');
    expect(rejected?.is_error).toBe(true);
  });

  it('caps at maxIterations with a helpful final text', async () => {
    const dispatchTool = vi.fn().mockResolvedValue({ kind: 'read', data: {}, resultCount: 0 });
    const responses: AnthropicResponse[] = Array.from({ length: 3 }, () => ({
      content: [TOOL_USE_BLOCK('tu', 'list-low-stock', {})],
      stop_reason: 'tool_use',
    }));
    const anthropic = fakeStreaming(responses);
    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'spin', maxIterations: 3 },
    );
    expect(result.finalText).toMatch(/ran out of steps/i);
  });

  it('aborts after 3 consecutive dispatch throws', async () => {
    const dispatchTool = vi
      .fn()
      .mockRejectedValueOnce(new Error('Invalid input'))
      .mockRejectedValueOnce(new Error('Invalid input'))
      .mockRejectedValueOnce(new Error('Invalid input'));
    const anthropic = fakeStreaming([
      {
        content: [TOOL_USE_BLOCK('tu_1', 'snooze-rec', { recId: 'not-a-uuid' })],
        stop_reason: 'tool_use',
      },
      {
        content: [TOOL_USE_BLOCK('tu_2', 'snooze-rec', { recId: 'not-a-uuid' })],
        stop_reason: 'tool_use',
      },
      {
        content: [TOOL_USE_BLOCK('tu_3', 'snooze-rec', { recId: 'not-a-uuid' })],
        stop_reason: 'tool_use',
      },
      // The model's pass after the third failure still reaches for a tool.
      {
        content: [TOOL_USE_BLOCK('tu_4', 'snooze-rec', { recId: 'not-a-uuid' })],
        stop_reason: 'tool_use',
      },
    ]);
    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'snooze', maxIterations: 8 },
    );
    expect(dispatchTool).toHaveBeenCalledTimes(3);
    expect(result.finalText).toMatch(/couldn't complete that/i);
  });

  // dispatchTool catches internally and RETURNS errors, so a breaker that only
  // counted throws never fired: the model could burn every iteration retrying
  // the same failing call.
  it('ends the turn after 3 consecutive error RESULTS', async () => {
    const dispatchTool = vi.fn().mockResolvedValue({
      kind: 'error',
      error: 'not found',
      detail: 'No recommendation with that id.',
    } satisfies ToolResult);
    // Four replies: the fourth is the model's pass after the third failure,
    // and it still reaches for a tool.
    const anthropic = fakeStreaming(
      Array.from({ length: 4 }, (_, i) => ({
        content: [TOOL_USE_BLOCK(`tu_${i}`, 'snooze-rec', { recId: 'r-x' })],
        stop_reason: 'tool_use' as const,
      })),
    );
    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'snooze', maxIterations: 8 },
    );
    expect(dispatchTool).toHaveBeenCalledTimes(3);
    expect(result.finalText).toMatch(/couldn't complete that/i);
  });

  it('resets the error breaker when a read succeeds in between', async () => {
    const dispatchTool = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'error', error: 'not found' } satisfies ToolResult)
      .mockResolvedValueOnce({ kind: 'error', error: 'not found' } satisfies ToolResult)
      .mockResolvedValueOnce({ kind: 'read', data: {}, resultCount: 0 } satisfies ToolResult)
      .mockResolvedValueOnce({ kind: 'error', error: 'not found' } satisfies ToolResult);
    const anthropic = fakeStreaming([
      ...Array.from({ length: 4 }, (_, i) => ({
        content: [TOOL_USE_BLOCK(`tu_${i}`, 'snooze-rec', { recId: 'r-x' })],
        stop_reason: 'tool_use' as const,
      })),
      { content: [TEXT_BLOCK('Done.')], stop_reason: 'end_turn' },
    ]);
    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'snooze', maxIterations: 8 },
    );
    expect(result.finalText).toBe('Done.');
  });

  // A reply's parallel calls are one attempt, made before the model has seen
  // any result. Counting them one by one ended the turn on the third refusal and
  // left the user with the lead-in ("Let me pull those up.") and no reason.
  it('sends three parallel refusals from one reply back to the model', async () => {
    const dispatchTool = vi.fn().mockResolvedValue({
      kind: 'error',
      error: 'permission denied',
      detail: 'Restock is coming soon.',
    } satisfies ToolResult);
    const requests: MessageRequest[] = [];
    const anthropic = fakeStreaming(
      [
        {
          content: [
            TEXT_BLOCK('Let me pull those up.'),
            TOOL_USE_BLOCK('tu_1', 'savings-summary', {}),
            TOOL_USE_BLOCK('tu_2', 'list-active-recs', {}),
            TOOL_USE_BLOCK('tu_3', 'list-approved-orders', {}),
          ],
          stop_reason: 'tool_use',
        },
        {
          content: [TEXT_BLOCK('Restock is coming soon, so those are not available yet.')],
          stop_reason: 'end_turn',
        },
      ],
      requests,
    );
    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'savings, recs and orders?', maxIterations: 8 },
    );
    expect(dispatchTool).toHaveBeenCalledTimes(3);
    expect(requests).toHaveLength(2);
    const sentBack = (requests[1]!.messages.at(-1)!.content as AnthropicBlock[]).filter(
      (b): b is ToolResultBlock => b.type === 'tool_result',
    );
    expect(sentBack.map((b) => [b.tool_use_id, JSON.parse(b.content) as unknown])).toEqual(
      ['tu_1', 'tu_2', 'tu_3'].map((id) => [
        id,
        { error: 'permission denied', detail: 'Restock is coming soon.' },
      ]),
    );
    expect(result.finalText).toBe('Restock is coming soon, so those are not available yet.');
  });

  it('ends the turn when the model keeps sending batches that all fail', async () => {
    const dispatchTool = failingDispatch();
    const requests: MessageRequest[] = [];
    const anthropic = fakeStreaming(
      [failingBatch(1), failingBatch(2), failingBatch(3), failingBatch(4)],
      requests,
    );
    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'snooze and dismiss', maxIterations: 8 },
    );
    // Three failing batches ran and went back to the model; its fourth reply
    // still reached for tools, so the breaker ended the turn without running it.
    expect(requests).toHaveLength(4);
    expect(dispatchTool).toHaveBeenCalledTimes(6);
    expect(result.finalText).toMatch(/couldn't complete that/i);
  });

  it('lets the model answer after its third failing batch', async () => {
    const anthropic = fakeStreaming([
      failingBatch(1),
      failingBatch(2),
      failingBatch(3),
      { content: [TEXT_BLOCK('Those recommendations no longer exist.')], stop_reason: 'end_turn' },
    ]);
    const result = await runChatTurn(
      { anthropic, dispatchTool: failingDispatch(), meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'snooze and dismiss', maxIterations: 8 },
    );
    expect(result.finalText).toBe('Those recommendations no longer exist.');
  });

  it('does not count a batch with any successful call as a strike', async () => {
    const dispatchTool = vi
      .fn()
      .mockImplementation((call: ToolCallInput): Promise<ToolResult> =>
        call.name === 'search-inventory'
          ? Promise.resolve({ kind: 'read', data: [], resultCount: 0 })
          : Promise.resolve({ kind: 'error', error: 'not found' }),
      );
    const anthropic = fakeStreaming([
      {
        content: [
          TOOL_USE_BLOCK('tu_1', 'search-inventory', {}),
          TOOL_USE_BLOCK('tu_2', 'snooze-rec', {}),
          TOOL_USE_BLOCK('tu_3', 'snooze-rec', {}),
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          TOOL_USE_BLOCK('tu_4', 'snooze-rec', {}),
          TOOL_USE_BLOCK('tu_5', 'snooze-rec', {}),
          TOOL_USE_BLOCK('tu_6', 'search-inventory', {}),
        ],
        stop_reason: 'tool_use',
      },
      { content: [TEXT_BLOCK('Done.')], stop_reason: 'end_turn' },
    ]);
    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'snooze', maxIterations: 8 },
    );
    expect(dispatchTool).toHaveBeenCalledTimes(6);
    expect(result.finalText).toBe('Done.');
  });

  it('embeds explainer nudge in the tool_results user turn (no consecutive user msgs)', async () => {
    const dispatchTool = vi.fn().mockImplementation((call: ToolCallInput): Promise<ToolResult> => {
      if (call.name === 'snooze-rec') {
        return Promise.resolve({
          kind: 'write',
          proposal: {
            tool: 'snooze-rec',
            recId: 'r-1',
            humanLabel: 'Bandages — Acme',
            until: '2026-06-01T00:00:00Z',
          },
        });
      }
      return Promise.reject(new Error('unknown tool'));
    });

    let callIndex = 0;
    let explainerReq: MessageRequest | null = null;
    const responses: AnthropicResponse[] = [
      {
        content: [
          TOOL_USE_BLOCK('tu_1', 'snooze-rec', { recId: 'r-1', until: '2026-06-01T00:00:00Z' }),
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [TEXT_BLOCK('I will snooze that rec for 2 weeks if you confirm.')],
        stop_reason: 'end_turn',
      },
    ];
    const anthropic: StreamingAnthropic = {
      streamMessage(req) {
        const idx = callIndex++;
        if (idx === 1) {
          explainerReq = req;
        }
        const response = responses[idx]!;
        return {
          onText(_fn) {
            /* no-op */
          },
          finalMessage: () => Promise.resolve(response),
        };
      },
    };

    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'snooze bandages', maxIterations: 8 },
    );
    expect(result.proposal?.tool).toBe('snooze-rec');
    // 2 Claude calls: initial tool_use → final explainer (no tools)
    expect(callIndex).toBe(2);

    // Inspect the explainer call (second call) — its messages MUST alternate
    // roles, with the final user message containing BOTH the tool_result
    // blocks AND the nudge text block.
    if (!explainerReq) throw new Error('expected explainer call');
    const capturedReq = explainerReq as MessageRequest;
    expect(capturedReq.tools).toEqual([]);
    const msgs = capturedReq.messages;

    // Strict role alternation: no two consecutive same-role messages.
    for (let i = 1; i < msgs.length; i++) {
      const prev = msgs[i - 1];
      const cur = msgs[i];
      if (!prev || !cur) throw new Error('unexpected undefined message');
      expect(cur.role).not.toBe(prev.role);
    }

    // Last message is the user turn carrying tool_results + nudge text.
    const last = msgs[msgs.length - 1];
    if (!last) throw new Error('expected at least one message');
    expect(last.role).toBe('user');
    expect(Array.isArray(last.content)).toBe(true);
    const contentBlocks = last.content as { type: string; text?: string }[];
    const toolResultBlocks = contentBlocks.filter((b) => b.type === 'tool_result');
    const textBlocks = contentBlocks.filter((b) => b.type === 'text');
    expect(toolResultBlocks.length).toBeGreaterThanOrEqual(1);
    expect(textBlocks.length).toBeGreaterThanOrEqual(1);
    // The explainer narrates the staged action but must NOT re-ask for
    // confirmation — the card already carries a Confirm button, so a second
    // prose "should I?"/"please confirm" would double-confirm the user (PM-170).
    expect(
      textBlocks.some((b) => /state what this staged action will do/i.test(b.text ?? '')),
    ).toBe(true);
    expect(textBlocks.some((b) => /do not ask the user to confirm again/i.test(b.text ?? ''))).toBe(
      true,
    );
  });

  it('feeds sanitized error result back to Claude when dispatch returns kind:error', async () => {
    const dispatchTool = vi.fn().mockResolvedValue({
      kind: 'error',
      error: 'permission denied',
    });
    const anthropic = fakeStreaming([
      {
        content: [TOOL_USE_BLOCK('tu_1', 'soft-remove-item', {})],
        stop_reason: 'tool_use',
      },
      {
        content: [TEXT_BLOCK('You do not have permission to remove items.')],
        stop_reason: 'end_turn',
      },
    ]);
    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: 'remove X', maxIterations: 8 },
    );
    expect(result.finalText).toMatch(/permission/i);
    expect(result.proposal).toBeUndefined();
  });

  // The detail is the difference between a recoverable error and a dead end:
  // dropping it is why Argus told a user "the available rooms in your system
  // are:" and then listed nothing — it had never been given the list.
  it('forwards a tool error detail to Claude alongside the category', async () => {
    const requests: MessageRequest[] = [];
    const responses: AnthropicResponse[] = [
      { content: [TOOL_USE_BLOCK('tu_1', 'move-stock', {})], stop_reason: 'tool_use' },
      { content: [TEXT_BLOCK('Which room?')], stop_reason: 'end_turn' },
    ];
    let i = 0;
    const anthropic: StreamingAnthropic = {
      streamMessage(req) {
        requests.push(req);
        const response = responses[i++]!;
        return {
          onText(_fn) {
            /* no-op */
          },
          finalMessage: () => Promise.resolve(response),
        };
      },
    };
    await runChatTurn(
      {
        anthropic,
        meter: { orgId: 'org-test' },
        dispatchTool: () =>
          Promise.resolve({
            kind: 'error',
            error: 'invalid input',
            detail:
              'There is no room named "main room". Ask the user to pick one of: Pantry, Storage',
          } as ToolResult),
      },
      { systemPrompt: 'sys', userMessage: 'move 10 to main room', maxIterations: 4 },
    );
    const sent = JSON.stringify(requests.at(-1)?.messages ?? []);
    expect(sent).toContain('Pantry, Storage');
    expect(sent).toContain('invalid input');
  });

  it('omits detail when the tool did not author one', async () => {
    const requests: MessageRequest[] = [];
    const responses: AnthropicResponse[] = [
      { content: [TOOL_USE_BLOCK('tu_1', 'soft-remove-item', {})], stop_reason: 'tool_use' },
      { content: [TEXT_BLOCK('No permission.')], stop_reason: 'end_turn' },
    ];
    let i = 0;
    const anthropic: StreamingAnthropic = {
      streamMessage(req) {
        requests.push(req);
        const response = responses[i++]!;
        return {
          onText(_fn) {
            /* no-op */
          },
          finalMessage: () => Promise.resolve(response),
        };
      },
    };
    await runChatTurn(
      {
        anthropic,
        meter: { orgId: 'org-test' },
        dispatchTool: () =>
          Promise.resolve({ kind: 'error', error: 'permission denied' } as ToolResult),
      },
      { systemPrompt: 'sys', userMessage: 'remove X', maxIterations: 4 },
    );
    expect(JSON.stringify(requests.at(-1)?.messages ?? [])).not.toContain('detail');
  });

  it('emits activity for each tool, streams text deltas, and emits proposal', async () => {
    const responses: AnthropicResponse[] = [
      {
        content: [TOOL_USE_BLOCK('t1', 'search-inventory', { query: 'rice' })],
        stop_reason: 'tool_use',
      },
      { content: [TEXT_BLOCK('You have 5 rice.')], stop_reason: 'end_turn' },
    ];
    const events: LoopEvent[] = [];
    const result = await runChatTurn(
      {
        anthropic: fakeStreaming(responses),
        meter: { orgId: 'org-test' },
        dispatchTool: () => Promise.resolve({ kind: 'read', resultCount: 1, data: [{ id: 'i1' }] }),
      },
      { systemPrompt: 'sys', userMessage: 'how much rice?', maxIterations: 4 },
      (e) => events.push(e),
    );
    expect(events).toContainEqual({ type: 'activity', tool: 'search-inventory' });
    expect(events).toContainEqual({ type: 'text', delta: 'You have 5 rice.' });
    expect(result.finalText).toBe('You have 5 rice.');
    expect(result.readSummary).toEqual([{ tool: 'search-inventory', resultCount: 1 }]);
  });
});

describe('runChatTurn — suggestion collection', () => {
  // Deleting the `signalsFor` call from the loop left the whole suite green:
  // signalsFor was tested in isolation, loop.test never asserted
  // `result.suggestions`, and turn.test mocks runChatTurn wholesale. The feature
  // could have emitted zero chips in production forever.
  it('derives chips from a read result that carries an actionable signal', async () => {
    const dispatchTool = vi.fn().mockImplementation((call: ToolCallInput): Promise<ToolResult> => {
      if (call.name === 'list-low-stock') {
        return Promise.resolve({
          kind: 'read',
          data: {
            items: [],
            summary: { buy: 16, move: 4, attention: 20, rooms: 7 },
            stockRowsWithPar: 12,
            stockRowsTotal: 54,
          },
          resultCount: 0,
        });
      }
      return Promise.reject(new Error('unknown tool'));
    });
    const anthropic = fakeStreaming([
      { content: [TOOL_USE_BLOCK('tu_1', 'list-low-stock', {})], stop_reason: 'tool_use' },
      { content: [TEXT_BLOCK('16 products need restocking.')], stop_reason: 'end_turn' },
    ]);
    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: "what's low?", maxIterations: 8 },
    );
    expect(result.suggestions.map((s) => s.label)).toContain('See what to order');
  });

  it('offers nothing when the reads surfaced nothing to act on', async () => {
    const dispatchTool = vi.fn().mockImplementation((): Promise<ToolResult> => {
      return Promise.resolve({
        kind: 'read',
        data: {
          items: [],
          summary: { buy: 0, move: 0, attention: 0, rooms: 0 },
          stockRowsWithPar: 9,
          stockRowsTotal: 9,
        },
        resultCount: 0,
      });
    });
    const anthropic = fakeStreaming([
      { content: [TOOL_USE_BLOCK('tu_1', 'list-low-stock', {})], stop_reason: 'tool_use' },
      { content: [TEXT_BLOCK("You're fully stocked.")], stop_reason: 'end_turn' },
    ]);
    const result = await runChatTurn(
      { anthropic, dispatchTool, meter: { orgId: 'org-test' } },
      { systemPrompt: 'sys', userMessage: "what's low?", maxIterations: 8 },
    );
    expect(result.suggestions).toEqual([]);
  });
});
