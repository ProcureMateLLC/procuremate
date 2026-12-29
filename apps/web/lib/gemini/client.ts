import 'server-only';

import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';
import type { TokenUsage } from '@/lib/ai-credit/pricing';
import type { ChatContentPart } from '@/lib/vision/clip-recognition';

/**
 * The one Gemini seam. Google's OpenAI-compatible chat endpoint with JSON-schema
 * structured output, the same request shape the evaluation scripts use, so the
 * evaluator and production share one request contract. Gemini 3.8 uses an
 * explicit reasoning effort; deprecated temperature/top-p controls are absent.
 * Two readings of one clip are not interchangeable acceptance evidence.
 *
 * Every failure is one of three kinds, because each one is billed and retried
 * differently:
 * - `GeminiUnusableReplyError`: Google answered 200, so it billed the call, but
 *   the reply cannot be used, including a 200 whose body was cut off before it
 *   was read. It carries what Google says it spent, when available.
 * - `GeminiRefusedError`: Google refused the request outright (400/401/402/403/
 *   404). Sending the same request again gets the same answer.
 * - plain `GeminiError`: no answer at all, or a transient one (429, 5xx, a
 *   network fault, the deadline before Google answered).
 *
 * Never logs the API key or the image bytes.
 */

export const GEMINI_CHAT_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
/** Bad request, bad or revoked key, spend cap reached, no access, model retired. */
const REFUSAL_STATUSES = new Set([400, 401, 402, 403, 404]);
const ATTEMPTS = 3;
const MAX_RESPONSE_BYTES = 1024 * 1024;

export class GeminiNotConfiguredError extends Error {
  constructor() {
    super('GEMINI_API_KEY is not configured');
    this.name = 'GeminiNotConfiguredError';
  }
}

export class GeminiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = 'GeminiError';
  }
}

/** A deterministic refusal: the same request will be refused again. */
export class GeminiRefusedError extends GeminiError {
  constructor(status: number) {
    super(`gemini refused the request (${status})`, status);
    this.name = 'GeminiRefusedError';
  }
}

export type GeminiUnusableReason =
  /** `finish_reason` was not `stop`: a length cutoff or a safety stop. */
  | 'stopped_early'
  /** Not exactly one choice, a tool call, or content that is not text. */
  | 'no_text'
  /** The body ran past the read limit, so its usage block was never reached. */
  | 'too_large'
  /** The body was not a JSON object. */
  | 'unreadable'
  /** Google answered 200 (and billed it), but the body was cut off, by the deadline
   *  or the connection, before it was read; its usage is unknown. */
  | 'body_cut_off'
  /** The whole body arrived, but after the request's deadline. */
  | 'late';

/** What a 200 reply says Google billed, whatever became of the reply itself. */
export interface GeminiBilledCall {
  /** The model the provider says answered; the meter is keyed on it. */
  model: string;
  /**
   * What the meter charges. `undefined` when the reply carried no usage block: an
   * unknown cost, not a zero one. `output_tokens` includes thinking (X-5, see
   * `billedOutput`), so it can exceed `completionTokens`.
   */
  usage: TokenUsage | undefined;
  /**
   * `total_tokens - prompt_tokens - completion_tokens`: reasoning the endpoint
   * reports only in the total. Billed inside `usage.output_tokens` (X-5, decided
   * 2026-10-19) and also logged as this breakdown. `null` when the reply did not
   * report all three counts as whole non-negative numbers, or they do not add up.
   */
  thinkingTokens: number | null;
  /** Raw provider counts, independent of any billing rule; null when unreported. */
  promptTokens?: number | null;
  completionTokens?: number | null;
  /** Requests made before this 200 reply, including the successful attempt. */
  attempts?: number;
}

/**
 * Google answered 200, and so billed the call, but the reply cannot be used.
 * Sending the same clip again pays again for a reply of the same kind, so the
 * caller meters `usage` and does not retry.
 */
export class GeminiUnusableReplyError extends GeminiError implements GeminiBilledCall {
  readonly model: string;
  readonly usage: TokenUsage | undefined;
  readonly thinkingTokens: number | null;
  readonly promptTokens?: number | null;
  readonly completionTokens?: number | null;
  readonly attempts?: number;

  constructor(
    message: string,
    readonly reason: GeminiUnusableReason,
    billed: GeminiBilledCall,
    readonly finishReason: string | null = null,
  ) {
    super(message, 200);
    this.name = 'GeminiUnusableReplyError';
    this.model = billed.model;
    this.usage = billed.usage;
    this.thinkingTokens = billed.thinkingTokens;
    this.promptTokens = billed.promptTokens;
    this.completionTokens = billed.completionTokens;
    this.attempts = billed.attempts;
  }
}

export interface GeminiStructuredRequest {
  model: string;
  content: ChatContentPart[];
  schemaName: string;
  schema: Record<string, unknown>;
  generation: { reasoning_effort: 'low' | 'medium' | 'high'; max_tokens: number };
  /** Whole-call ceiling, retries included. */
  timeoutMs: number;
}

export interface GeminiStructuredReply extends GeminiBilledCall {
  text: string;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

function usageBlock(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const usage = payload.usage;
  return usage && typeof usage === 'object' && !Array.isArray(usage)
    ? (usage as Record<string, unknown>)
    : undefined;
}

function count(usage: Record<string, unknown>, key: string): number | undefined {
  const value = usage[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** What the reply says it cost, read before anything about the reply is judged. */
function billedCall(payload: Record<string, unknown>, requestedModel: string): GeminiBilledCall {
  const model = typeof payload.model === 'string' && payload.model ? payload.model : requestedModel;
  const usage = usageBlock(payload);
  if (!usage) {
    return {
      model,
      usage: undefined,
      thinkingTokens: null,
      promptTokens: null,
      completionTokens: null,
    };
  }
  const prompt = count(usage, 'prompt_tokens');
  const completion = count(usage, 'completion_tokens');
  const total = count(usage, 'total_tokens');
  const thinking =
    isTokenCount(prompt) && isTokenCount(completion) && isTokenCount(total)
      ? total - prompt - completion
      : null;
  return {
    model,
    usage: { input_tokens: prompt, output_tokens: billedOutput(completion, thinking) },
    thinkingTokens: thinking !== null && thinking >= 0 ? thinking : null,
    promptTokens: prompt ?? null,
    completionTokens: completion ?? null,
  };
}

function isTokenCount(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Output the meter charges (X-5, decided 2026-10-19; Google prices thinking as
 * output). With whole prompt, completion and total counts that is
 * `max(completion, total - prompt)`: thinking is part of it, never added on top.
 * Otherwise it is the reported completion alone. A separate
 * `completion_tokens_details.reasoning_tokens` is never added: nothing shows it
 * excludes completion, so adding it could charge the same tokens twice.
 */
function billedOutput(completion: number | undefined, thinking: number | null): number | undefined {
  return completion !== undefined && thinking !== null && thinking > 0
    ? completion + thinking
    : completion;
}

/** A bounded provider code, never arbitrary reply text in diagnostics. */
export function finishReasonCode(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 32 &&
    !/[^a-z_]/.test(value)
    ? value
    : 'other';
}

/** The single stopped text reply, or why there is none. */
function replyText(
  payload: Record<string, unknown>,
):
  | { text: string }
  | { reason: GeminiUnusableReason; message: string; finishReason: string | null } {
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length !== 1) {
    return {
      reason: 'no_text',
      message: 'gemini answered with no single choice',
      finishReason: null,
    };
  }
  const choice = choices[0] as Record<string, unknown>;
  const message = choice.message as Record<string, unknown> | undefined;
  if (choice.finish_reason !== 'stop') {
    const finishReason = finishReasonCode(choice.finish_reason);
    return {
      reason: 'stopped_early',
      message: `gemini stopped early (${finishReason ?? 'unknown'})`,
      finishReason,
    };
  }
  if (!message || message.tool_calls || typeof message.content !== 'string') {
    return {
      reason: 'no_text',
      message: 'gemini reply carried no text content',
      finishReason: null,
    };
  }
  return { text: message.content };
}

/**
 * Judge a 200 reply. Its usage is read first: Google billed it whatever happens
 * next, so every way of rejecting it carries what it cost.
 */
function answeredReply(
  raw: string | null,
  requestedModel: string,
  late: boolean,
  attempts: number,
): GeminiStructuredReply {
  if (raw === null) {
    throw new GeminiUnusableReplyError('gemini response exceeded its limit', 'too_large', {
      model: requestedModel,
      usage: undefined,
      thinkingTokens: null,
      promptTokens: null,
      completionTokens: null,
      attempts,
    });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    payload = null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new GeminiUnusableReplyError('gemini answered with an unreadable body', 'unreadable', {
      model: requestedModel,
      usage: undefined,
      thinkingTokens: null,
      promptTokens: null,
      completionTokens: null,
      attempts,
    });
  }
  const record = payload as Record<string, unknown>;
  const billed = { ...billedCall(record, requestedModel), attempts };
  const reply = replyText(record);
  if ('reason' in reply) {
    throw new GeminiUnusableReplyError(reply.message, reply.reason, billed, reply.finishReason);
  }
  if (late) {
    throw new GeminiUnusableReplyError('gemini reply arrived after the deadline', 'late', billed);
  }
  return { text: reply.text, ...billed };
}

/**
 * Bound bytes as they arrive; a stalled body must obey the request's deadline too.
 * `null` when the body ran past the limit (the rest is cancelled, never read).
 */
async function readResponse(response: Response, signal: AbortSignal): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    void reader.cancel().catch(() => undefined);
  };
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      if (signal.aborted) throw new GeminiError('gemini request timed out', null);
      const { done, value } = await reader.read();
      if (done) {
        // Cancelling ends the stream too: a body the deadline cut short is no reply.
        if (cancelled) throw new GeminiError('gemini request timed out', null);
        return text + decoder.decode();
      }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export async function completeStructured(
  request: GeminiStructuredRequest,
  deps: { fetchImpl?: FetchLike; sleep?: (ms: number) => Promise<void> } = {},
): Promise<GeminiStructuredReply> {
  const apiKey = getEnv().GEMINI_API_KEY;
  if (!apiKey) throw new GeminiNotConfiguredError();
  const fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const body = JSON.stringify({
    model: request.model,
    ...request.generation,
    response_format: {
      type: 'json_schema',
      json_schema: { name: request.schemaName, strict: true, schema: request.schema },
    },
    messages: [{ role: 'user', content: request.content }],
  });
  const deadline = Date.now() + request.timeoutMs;
  const controller = new AbortController();
  const pastDeadline = () => controller.signal.aborted || Date.now() >= deadline;
  const checkDeadline = () => {
    if (pastDeadline()) throw new GeminiError('gemini request timed out', null);
  };
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  try {
    let last = new GeminiError('gemini request did not complete', null);
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      checkDeadline();
      if (attempt > 0) {
        await sleep(Math.min(deadline - Date.now(), 2000 * attempt));
        checkDeadline();
      }
      let response: Response;
      let raw: string | null;
      let answeredStatus: number | null = null;
      try {
        response = await fetchImpl(GEMINI_CHAT_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body,
          signal: controller.signal,
        });
        answeredStatus = response.status;
        raw = await readResponse(response, controller.signal);
      } catch (error) {
        if (answeredStatus === 200) {
          // The body never arrived, so neither did its usage block: an unknown
          // cost (a NULL in the meter), never a guessed one.
          throw new GeminiUnusableReplyError(
            'gemini reply was cut off before it was read',
            'body_cut_off',
            {
              model: request.model,
              usage: undefined,
              thinkingTokens: null,
              promptTokens: null,
              completionTokens: null,
              attempts: attempt + 1,
            },
          );
        }
        checkDeadline();
        if (error instanceof GeminiError) throw error;
        last = new GeminiError(
          error instanceof Error && error.name === 'AbortError'
            ? 'gemini request timed out'
            : 'gemini request did not complete',
          null,
        );
        continue;
      }
      // A 200 was billed. Judge it, deadline included, only after reading its usage.
      if (response.status === 200) {
        return answeredReply(raw, request.model, pastDeadline(), attempt + 1);
      }
      // Anything else is judged by its status alone; its body is never used.
      checkDeadline();
      if (RETRY_STATUSES.has(response.status)) {
        last = new GeminiError(`gemini answered ${response.status}`, response.status);
        logger.warn('gemini transient failure', {
          subsystem: 'web:gemini',
          status: response.status,
          attempt,
        });
        continue;
      }
      if (REFUSAL_STATUSES.has(response.status)) throw new GeminiRefusedError(response.status);
      throw new GeminiError(`gemini answered ${response.status}`, response.status);
    }
    throw last;
  } finally {
    clearTimeout(timer);
  }
}
