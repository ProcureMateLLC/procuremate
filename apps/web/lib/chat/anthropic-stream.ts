import type Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'node:fs';

// ── shared Anthropic shapes (will be removed from loop.ts in a later task) ──
export interface CacheControl {
  type: 'ephemeral';
  ttl?: '5m' | '1h';
}
export interface TextBlock {
  type: 'text';
  text: string;
  cache_control?: CacheControl;
}
export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}
export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
  is_error?: boolean;
  cache_control?: CacheControl;
}
export interface ImageBlock {
  type: 'image';
  source: {
    type: 'base64';
    media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
    data: string;
  };
}
export interface DocumentBlock {
  type: 'document';
  source: { type: 'base64'; media_type: 'application/pdf'; data: string };
}
export type AnthropicBlock =
  TextBlock | ToolUseBlock | ToolResultBlock | ImageBlock | DocumentBlock;
export interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicBlock[] | string;
}
export interface AnthropicResponse {
  content: AnthropicBlock[];
  stop_reason: string;
  /**
   * Who ACTUALLY served this turn, for metering. The chat loop can be served by
   * OpenAI via createFallbackStreaming without noticing, so pricing must key on
   * these rather than on the Anthropic model the router asked for — otherwise a
   * gpt-4o turn is billed at Sonnet rates and labelled provider='anthropic'.
   * The Anthropic SDK's Message already carries `model`; the OpenAI shim sets
   * both explicitly.
   */
  model?: string;
  provider?: 'anthropic' | 'openai';
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

/**
 * A tool descriptor as the loop hands it to a provider: Anthropic's
 * `input_schema` shape (see TOOLS_FOR_CLAUDE). `input_schema` stays `unknown`
 * because it's a generated JSON-Schema object neither provider type-checks here
 * — the Anthropic SDK adapter casts the whole request, and the OpenAI adapter
 * passes it straight through as `parameters`.
 */
export interface ClaudeToolDescriptor {
  name: string;
  description: string;
  input_schema: unknown;
}

export interface MessageRequest {
  model: string;
  max_tokens: number;
  system: { type: 'text'; text: string; cache_control?: CacheControl }[];
  messages: AnthropicMessage[];
  tools: ClaudeToolDescriptor[];
  metadata?: { user_id?: string };
}

export interface StreamedTurn {
  onText(cb: (delta: string) => void): void;
  finalMessage(): Promise<AnthropicResponse>;
}
export interface StreamingAnthropic {
  streamMessage(req: MessageRequest, signal?: AbortSignal): StreamedTurn;
}

/** Real impl: wrap the SDK's streaming API. */
export function createStreamingAnthropic(client: Anthropic): StreamingAnthropic {
  return {
    streamMessage(req, signal) {
      const stream = client.messages.stream(req as never, signal ? { signal } : undefined);
      return {
        onText(cb) {
          stream.on('text', cb);
        },
        async finalMessage() {
          return (await stream.finalMessage()) as unknown as AnthropicResponse;
        },
      };
    },
  };
}

// Per-path call counter, reset when the fixture file's contents change.
const callCounts = new Map<string, number>();
const lastContents = new Map<string, string>();

/** Scripted impl for Playwright E2E (gated by CHAT_TEST_SCRIPT_PATH). Reads a
 *  JSON array of scripted responses and surfaces each one as a stream. */
export function loadScriptedStreamingAnthropic(scriptPath: string): StreamingAnthropic {
  return {
    streamMessage() {
      const raw = readFileSync(scriptPath, 'utf-8');
      const responses = JSON.parse(raw) as AnthropicResponse[];
      if (lastContents.get(scriptPath) !== raw) {
        callCounts.set(scriptPath, 0);
        lastContents.set(scriptPath, raw);
      }
      const i = callCounts.get(scriptPath) ?? 0;
      if (i >= responses.length) throw new Error('Chat test script exhausted');
      callCounts.set(scriptPath, i + 1);
      const response = responses[i]!;
      let cb: ((delta: string) => void) | null = null;
      return {
        onText(fn) {
          cb = fn;
        },
        // eslint-disable-next-line @typescript-eslint/require-await
        async finalMessage() {
          const textBlock = response.content.find((b): b is TextBlock => b.type === 'text');
          if (textBlock && cb) cb(textBlock.text);
          return response;
        },
      };
    },
  };
}
