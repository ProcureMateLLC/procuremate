import type {
  MessageRequest,
  AnthropicResponse,
  AnthropicMessage,
  AnthropicBlock,
  ClaudeToolDescriptor,
  StreamingAnthropic,
  StreamedTurn,
} from './anthropic-stream';
import { logger } from '@/lib/logger';

/**
 * OpenAI adapter that satisfies the same `StreamingAnthropic` interface the chat
 * loop already consumes, so Argus can fall back to OpenAI without the loop
 * knowing which provider answered. It translates the loop's Anthropic-shaped
 * request (system + messages with text/tool_use/tool_result/image blocks, tools
 * as `input_schema`) into an OpenAI Chat Completions request (system/user/
 * assistant/tool messages, tools as `function`), streams the reply over SSE, and
 * translates the result back into an `AnthropicResponse` (text + `tool_use`
 * blocks, a mapped `stop_reason`, and usage).
 *
 * No new dependency: the request is a raw `fetch` to the Chat Completions
 * endpoint and the SSE stream is parsed by hand.
 *
 * Known gap: OpenAI Chat can't read PDF `document` blocks the way Claude can, so
 * a PDF attachment degrades to a text note. Images work.
 */

export interface OpenAIConfig {
  apiKey: string;
  model: string;
  /** Override for OpenAI-compatible gateways. Defaults to the OpenAI API. */
  baseUrl?: string;
}

// ── OpenAI request shapes (only the fields we send) ────────────────────────
interface OpenAIContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}
interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | OpenAIContentPart[] | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}
function blocksOf(content: AnthropicBlock[] | string): AnthropicBlock[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

/** Translate the loop's system prefix + Anthropic messages into OpenAI messages. */
export function toOpenAIMessages(
  system: MessageRequest['system'],
  messages: AnthropicMessage[],
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  const sysText = system
    .map((s) => s.text)
    .join('\n\n')
    .trim();
  if (sysText) out.push({ role: 'system', content: sysText });

  for (const m of messages) {
    const blocks = blocksOf(m.content);
    if (m.role === 'assistant') {
      let text = '';
      const toolCalls: OpenAIToolCall[] = [];
      for (const b of blocks) {
        if (b.type === 'text') text += b.text;
        else if (b.type === 'tool_use') {
          toolCalls.push({
            id: b.id,
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
          });
        }
      }
      const msg: OpenAIMessage = { role: 'assistant' };
      if (text) msg.content = text;
      if (toolCalls.length) msg.tool_calls = toolCalls;
      // OpenAI rejects a fully empty assistant message; if a turn has neither
      // text nor tool calls, send an empty-string content so the request is valid.
      if (!msg.content && !msg.tool_calls) msg.content = '';
      out.push(msg);
      continue;
    }

    // user turn: tool_result blocks each become their own `tool` message; any
    // remaining text/image blocks fold into one user message (PDF → note).
    const parts: OpenAIContentPart[] = [];
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        out.push({
          role: 'tool',
          tool_call_id: b.tool_use_id,
          content: typeof b.content === 'string' ? b.content : JSON.stringify(b.content),
        });
      } else if (b.type === 'text') {
        parts.push({ type: 'text', text: b.text });
      } else if (b.type === 'image') {
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` },
        });
      } else if (b.type === 'document') {
        parts.push({
          type: 'text',
          text: '[A PDF was attached, but the fallback provider cannot read PDFs.]',
        });
      }
    }
    if (parts.length === 0) continue;
    // Collapse a text-only part list into a plain string (cheaper + universally supported).
    if (parts.every((p) => p.type === 'text')) {
      out.push({ role: 'user', content: parts.map((p) => p.text ?? '').join('\n') });
    } else {
      out.push({ role: 'user', content: parts });
    }
  }
  return out;
}

/** Anthropic tool descriptors (`input_schema`) → OpenAI `function` tools. */
export function toOpenAITools(tools: ClaudeToolDescriptor[]): unknown[] {
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
}

export function toOpenAIRequestBody(req: MessageRequest, model: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    // Not `max_tokens`: GPT-5-family chat models reject it ("use
    // max_completion_tokens"), which 400'd the capable tier's fallback and
    // failed the turn. Every current chat model accepts this name.
    max_completion_tokens: req.max_tokens,
    messages: toOpenAIMessages(req.system, req.messages),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (req.tools.length > 0) body.tools = toOpenAITools(req.tools);
  return body;
}

// ── Streaming assembly (pure) ──────────────────────────────────────────────
export interface StreamAccumulator {
  text: string;
  toolCalls: Map<number, { id: string; name: string; args: string }>;
  finishReason: string | null;
  usage: { prompt_tokens?: number; completion_tokens?: number } | null;
}

export function newAccumulator(): StreamAccumulator {
  return { text: '', toolCalls: new Map(), finishReason: null, usage: null };
}

interface OpenAIStreamChunk {
  choices?: {
    delta?: {
      content?: string | null;
      tool_calls?: {
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  // OpenAI can emit an error object INSIDE a 200 stream (content filter, a
  // mid-generation server error, a quota trip). It has no choices/usage, so it
  // must be detected explicitly or it vanishes.
  error?: { message?: string; code?: string; type?: string } | null;
}

/** Fold one streamed chunk into the accumulator, emitting any text delta. */
export function applyChunk(
  acc: StreamAccumulator,
  chunk: OpenAIStreamChunk,
  onText: (delta: string) => void,
): void {
  const choice = chunk.choices?.[0];
  if (choice) {
    const delta = choice.delta ?? {};
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      acc.text += delta.content;
      onText(delta.content);
    }
    for (const tc of delta.tool_calls ?? []) {
      const idx = tc.index ?? 0;
      let entry = acc.toolCalls.get(idx);
      if (!entry) {
        entry = { id: '', name: '', args: '' };
        acc.toolCalls.set(idx, entry);
      }
      if (tc.id) entry.id = tc.id;
      if (tc.function?.name) entry.name += tc.function.name;
      if (typeof tc.function?.arguments === 'string') entry.args += tc.function.arguments;
    }
    if (choice.finish_reason) acc.finishReason = choice.finish_reason;
  }
  if (chunk.usage) acc.usage = chunk.usage;
}

/** Assemble the accumulated stream into an Anthropic-shaped response. */
export function assembleResponse(acc: StreamAccumulator, model: string): AnthropicResponse {
  const content: AnthropicBlock[] = [];
  if (acc.text) content.push({ type: 'text', text: acc.text });
  for (const [, tc] of [...acc.toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
    let input: Record<string, unknown> = {};
    if (tc.args) {
      try {
        input = JSON.parse(tc.args) as Record<string, unknown>;
      } catch {
        input = {};
      }
    }
    content.push({ type: 'tool_use', id: tc.id || `call_${tc.name}`, name: tc.name, input });
  }
  const stop_reason =
    acc.finishReason === 'tool_calls'
      ? 'tool_use'
      : acc.finishReason === 'length'
        ? 'max_tokens'
        : 'end_turn';
  const usage = acc.usage
    ? { input_tokens: acc.usage.prompt_tokens, output_tokens: acc.usage.completion_tokens }
    : undefined;
  return { content, stop_reason, usage, model, provider: 'openai' as const };
}

/** Real impl: stream the OpenAI Chat Completions endpoint over raw fetch. */
export function createStreamingOpenAI(config: OpenAIConfig): StreamingAnthropic {
  const base = (config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '');
  return {
    streamMessage(req, signal): StreamedTurn {
      let textCb: (delta: string) => void = () => {
        /* replaced by onText() before finalMessage() runs */
      };
      return {
        onText(cb) {
          textCb = cb;
        },
        async finalMessage(): Promise<AnthropicResponse> {
          const res = await fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${config.apiKey}`,
            },
            body: JSON.stringify(toOpenAIRequestBody(req, config.model)),
            signal,
          });
          if (!res.ok || !res.body) {
            const detail = await res.text().catch(() => '');
            const err = new Error(`OpenAI ${res.status}: ${detail.slice(0, 300)}`);
            (err as { status?: number }).status = res.status;
            throw err;
          }
          const acc = newAccumulator();
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              if (!line.startsWith('data:')) continue;
              const data = line.slice(5).trim();
              if (data === '[DONE]' || data.length === 0) continue;
              let chunk: OpenAIStreamChunk;
              try {
                chunk = JSON.parse(data) as OpenAIStreamChunk;
              } catch {
                // The line-splitter only yields complete newline-terminated
                // lines, so a parse failure here is a genuinely unexpected frame,
                // not a partial — log it instead of dropping it silently.
                logger.warn('openai-stream: unparseable SSE data line', {
                  line: data.slice(0, 200),
                });
                continue;
              }
              // An error emitted mid-stream would otherwise be discarded (no
              // choices/usage) and the turn would end as a blank, "successful"
              // reply. Throw so it propagates to the route's logger.error +
              // describeChatFailure instead of vanishing.
              if (chunk.error) {
                throw new Error(`OpenAI stream error: ${chunk.error.message ?? 'unknown'}`);
              }
              applyChunk(acc, chunk, textCb);
            }
          }
          return assembleResponse(acc, config.model);
        },
      };
    },
  };
}
