import type { ReadSummary, ToolCallInput, ToolResult, WriteProposal, LoopEvent } from './types';
import { TOOLS_FOR_CLAUDE } from './tools';
import { signalsFor, deriveSuggestions, type ToolSignal, type FollowUp } from './suggestions';
import { meterAiUsage, type AiMeter } from '@/lib/ai-credit/record';
import type {
  CacheControl,
  TextBlock,
  ToolUseBlock,
  ToolResultBlock,
  AnthropicBlock,
  ImageBlock,
  DocumentBlock,
  StreamingAnthropic,
} from './anthropic-stream';

// Re-export so history.ts (and other callers) can keep importing from './loop'.
export type { AnthropicMessage } from './anthropic-stream';
import type { AnthropicMessage } from './anthropic-stream';

/**
 * A cache breakpoint. The system+tools prefix and the cross-turn history
 * breakpoint use `ttl: '1h'` so they survive the minutes-to-an-hour gap between
 * user turns — a 5-minute ephemeral cache would expire in that gap, so every
 * turn would re-pay the write at full price (the bulk of our token volume).
 * Within-turn rolling breakpoints fire seconds apart inside one tool loop, so
 * they stay on the default 5-minute TTL.
 */

/**
 * System prompt as a single cacheable text block. A `cache_control` breakpoint
 * on the (last) system block caches the entire stable prefix that renders
 * before it — i.e. the tool definitions AND the system prompt — as one unit.
 * That prefix is byte-identical on every iteration of the tool loop and across
 * turns within the cache TTL, so we read it instead of re-billing ~21 tool
 * schemas + the system prompt at full input price each call. Placing the
 * breakpoint here (rather than relying on top-level auto-placement on the last
 * message block) also keeps it reachable past the 20-block lookback window that
 * a long tool-use turn can blow through. 1h TTL so it survives between turns.
 */
type CachedSystem = { type: 'text'; text: string; cache_control?: CacheControl }[];

function cacheableSystem(systemPrompt: string): CachedSystem {
  return [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral', ttl: '1h' } }];
}

/**
 * Normalize a message's content to a block array. History arrives as plain
 * strings (see buildClaudeHistory); the live loop appends block arrays. We
 * render every message as blocks so a given message serializes byte-identically
 * whether it's the current turn's live message or replayed history next turn —
 * which is what lets a cross-turn cache breakpoint actually match and read.
 */
function toBlocks(content: AnthropicBlock[] | string): AnthropicBlock[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

/**
 * Place (or clear, with `cc === undefined`) a single cache breakpoint on the
 * LAST block of a message, clearing any marker already on that message first.
 * `cache_control` markers are NOT part of the cache key, so moving a breakpoint
 * between requests is safe — the content prefix still matches and reads hit.
 */
function setCacheControl(msg: AnthropicMessage, cc: CacheControl | undefined): void {
  const blocks = toBlocks(msg.content);
  msg.content = blocks;
  for (const b of blocks) delete (b as { cache_control?: CacheControl }).cache_control;
  const last = blocks[blocks.length - 1];
  if (cc && last) (last as { cache_control?: CacheControl }).cache_control = cc;
}

export interface RunChatTurnDeps {
  anthropic: StreamingAnthropic;
  dispatchTool: (call: ToolCallInput) => Promise<ToolResult>;
  model?: string;
  signal?: AbortSignal;
  /**
   * Org to bill this turn to. Required: a turn runs one API call per loop
   * iteration plus an optional explainer pass, and previously the whole turn
   * was recorded as a single row — so the meter reported a fraction of what
   * the turn actually cost.
   */
  meter: AiMeter;
}

export interface RunChatTurnInput {
  systemPrompt: string;
  userMessage: string;
  /**
   * Prior conversation turns (user-first, alternating, ending with assistant)
   * replayed so Argus is stateful across a session. The current userMessage is
   * appended after these. Defaults to none for single-turn callers/tests.
   */
  history?: AnthropicMessage[];
  maxIterations: number;
  /**
   * Optional vision/document blocks to prepend to the current user turn, before
   * the text message. Used when the request carries a file attachment — the
   * caller downloads the file, base64-encodes it, and passes the resulting
   * image or document block here so Claude can read it in the same turn.
   */
  userContentPrefix?: (ImageBlock | DocumentBlock)[];
}

export interface RunChatTurnResult {
  finalText: string;
  readSummary: ReadSummary[];
  proposal?: WriteProposal;
  /**
   * One-tap next actions, computed from the engine output this turn already
   * read (see ./suggestions). Empty when the reads surfaced nothing to act on,
   * so a healthy answer stays clean.
   */
  suggestions: FollowUp[];
}

export async function runChatTurn(
  deps: RunChatTurnDeps,
  input: RunChatTurnInput,
  onEvent?: (e: LoopEvent) => void,
): Promise<RunChatTurnResult> {
  const model = deps.model ?? process.env.ANTHROPIC_PRIMARY_MODEL ?? 'claude-sonnet-4-6';
  // Seed with prior history, then add the current user message. If history
  // ends with a user turn (rare — a prior turn that didn't persist a reply),
  // merge into it rather than appending a second consecutive user turn, which
  // the Anthropic API rejects.
  // Render history as block arrays up front so every message serializes
  // identically across turns (see toBlocks), then append the current user turn.
  const messages: AnthropicMessage[] = (input.history ?? []).map((m) => ({
    role: m.role,
    content: toBlocks(m.content),
  }));
  const tail = messages[messages.length - 1];
  if (tail?.role === 'user') {
    // Merge into a trailing user turn rather than emit two consecutive user
    // messages (the API rejects those). Prepend any vision prefix blocks first,
    // then concatenate the text into the last text block to mirror how
    // buildClaudeHistory collapses consecutive user rows next turn.
    const blocks = tail.content as AnthropicBlock[];
    if (input.userContentPrefix?.length) {
      blocks.unshift(...input.userContentPrefix);
    }
    const last = blocks[blocks.length - 1];
    if (last?.type === 'text') {
      last.text = `${last.text}\n\n${input.userMessage}`;
    } else {
      blocks.push({ type: 'text', text: input.userMessage });
    }
  } else {
    const prefix: AnthropicBlock[] = input.userContentPrefix ?? [];
    messages.push({
      role: 'user',
      content: [...prefix, { type: 'text', text: input.userMessage }],
    });
  }

  // Cross-turn history breakpoint (1h): caches the whole stable prefix —
  // system + tools + replayed history + this user turn — so the NEXT turn,
  // minutes-to-an-hour later, reads it instead of re-billing the conversation
  // at full price. Sits on the current user turn: the last byte-stable block
  // before the live tool loop starts mutating `messages`.
  setCacheControl(messages[messages.length - 1]!, { type: 'ephemeral', ttl: '1h' });
  // Within-turn rolling breakpoint (default 5m): moved to the latest tool-result
  // turn each iteration so iteration k+1 reads k's prefix. We clear the prior
  // one before setting the next to stay within the 4-breakpoint-per-request cap.
  let rollingTurn: AnthropicMessage | null = null;

  const readSummary: ReadSummary[] = [];
  // Engine facts worth acting on, collected as each read returns. See
  // ./suggestions — the buy/move call is read off the engine, never re-derived.
  const signals: ToolSignal[] = [];
  let proposal: WriteProposal | undefined;
  let lastText = '';
  // Circuit breaker: three replies in a row whose tool calls ALL failed end the
  // turn instead of letting the model retry blindly to the iteration cap.
  // Counted per reply, not per call — parallel calls are one attempt, made
  // before the model has seen any result — and a returned error counts like a
  // thrown one, since dispatchTool catches internally. Checked on the NEXT
  // reply, so the model always reads a failing batch (and can relay a refusal's
  // detail) before the breaker can end the turn.
  let failedReplies = 0;
  const bailOut = (): RunChatTurnResult => ({
    finalText: lastText || "I couldn't complete that — please try rephrasing your request.",
    readSummary,
    proposal,
    suggestions: deriveSuggestions(signals),
  });

  for (let i = 0; i < input.maxIterations; i++) {
    const turn = deps.anthropic.streamMessage(
      {
        model,
        max_tokens: 4096,
        system: cacheableSystem(input.systemPrompt),
        messages,
        tools: TOOLS_FOR_CLAUDE,
        metadata: { user_id: 'web:mate-chat' },
      },
      deps.signal,
    );
    turn.onText((delta) => onEvent?.({ type: 'text', delta }));
    const res = await turn.finalMessage();
    // res.model / res.provider are what ACTUALLY served the turn. The fallback
    // can hand the whole turn to OpenAI without the loop noticing, so metering
    // the requested Anthropic model would bill a gpt-4o turn at Sonnet rates
    // and label the row provider='anthropic'. res.provider is undefined for the
    // real Anthropic SDK and 'openai' for the fallback shim, so it alone is
    // authoritative — recordAiUsage defaults the undefined case to 'anthropic'.
    await meterAiUsage(deps.meter, res.model ?? model, 'chat', res.usage, {
      provider: res.provider,
      logExtra: { iteration: i },
    });

    const text = (res.content.find((b): b is TextBlock => b.type === 'text')?.text ?? '').trim();
    if (text) lastText = text;

    const toolUses = res.content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
    if (toolUses.length === 0) {
      return {
        finalText: lastText,
        readSummary,
        proposal,
        suggestions: deriveSuggestions(signals),
      };
    }
    if (failedReplies >= 3) return bailOut();

    // Add assistant turn (the model's content blocks) to the convo.
    messages.push({ role: 'assistant', content: res.content });

    const toolResults: ToolResultBlock[] = [];
    for (const tu of toolUses) {
      onEvent?.({ type: 'activity', tool: tu.name });
      try {
        const result = await deps.dispatchTool({ name: tu.name, input: tu.input });
        if (result.kind === 'read') {
          readSummary.push({ tool: tu.name, resultCount: result.resultCount });
          signals.push(...signalsFor(tu.name, result.data));
          toolResults.push({
            type: 'tool_result',
            tool_use_id: tu.id,
            content: JSON.stringify(result.data),
          });
        } else if (result.kind === 'write') {
          if (proposal) {
            // Only one write can be staged per turn — the user confirms a single
            // proposal card. Reject any extra write instead of silently
            // overwriting the first (which would leave Claude believing both were
            // staged while only the last persists).
            toolResults.push({
              type: 'tool_result',
              tool_use_id: tu.id,
              content: JSON.stringify({
                error:
                  'Only one action can be staged per turn. This one was NOT staged — ask the user to confirm the first action, then propose this one next.',
              }),
              is_error: true,
            });
          } else {
            proposal = result.proposal;
            toolResults.push({
              type: 'tool_result',
              tool_use_id: tu.id,
              content: JSON.stringify({
                proposed: true,
                label: 'Proposal staged for user confirm.',
              }),
            });
          }
        } else {
          // Sanitized category PLUS the tool's authored detail when it has one.
          // The detail is what makes an error recoverable — "no room named X,
          // pick one of: A, B, C" versus the bare category. Dropping it left
          // Claude relaying a list it had never been given, which is how the
          // user hit "the available rooms are:" followed by nothing. Only tools
          // set `detail`, and only with text they wrote for a person; raw driver
          // errors still collapse to the category (see sanitizeToolError).
          toolResults.push({
            type: 'tool_result',
            tool_use_id: tu.id,
            content: JSON.stringify({
              error: result.error,
              ...(result.detail ? { detail: result.detail } : {}),
            }),
            is_error: true,
          });
        }
      } catch {
        // Last resort — see failedReplies above.
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: JSON.stringify({ error: 'invalid input' }),
          is_error: true,
        });
      }
    }

    const toolResultTurn: AnthropicMessage = { role: 'user', content: toolResults };
    messages.push(toolResultTurn);
    failedReplies = toolResults.every((r) => r.is_error) ? failedReplies + 1 : 0;
    // Advance the within-turn rolling breakpoint to this tool-result turn so the
    // next iteration reads (rather than re-bills) everything up to here.
    if (rollingTurn) setCacheControl(rollingTurn, undefined);
    setCacheControl(toolResultTurn, { type: 'ephemeral' });
    rollingTurn = toolResultTurn;

    // If we collected a proposal, do ONE more Claude call with no tools to
    // get the confirm-explainer text. The nudge must live inside the
    // tool_results user turn (Anthropic requires strict role alternation —
    // appending a second consecutive user message would 400).
    if (proposal) {
      // The rolling marker sits on these tool-result blocks, which we're about
      // to re-embed in the explainer turn — clear it so we don't leave a stray
      // interior breakpoint, then put a fresh 5m marker on the explainer turn.
      // (rollingTurn was just assigned toolResultTurn above, so it's non-null here.)
      setCacheControl(rollingTurn, undefined);
      const explainerTurn: AnthropicMessage = {
        role: 'user',
        content: [
          ...toolResults,
          {
            type: 'text',
            text: 'In one short sentence, state what this staged action will do. The card already has a Confirm button, so do not ask the user to confirm again or pose a yes/no question. Do not call more tools.',
          },
        ],
      };
      setCacheControl(explainerTurn, { type: 'ephemeral' });
      const explainerMessages: AnthropicMessage[] = [...messages.slice(0, -1), explainerTurn];
      const explainTurn = deps.anthropic.streamMessage(
        {
          model,
          max_tokens: 1024,
          system: cacheableSystem(input.systemPrompt),
          messages: explainerMessages,
          tools: [],
          metadata: { user_id: 'web:mate-chat' },
        },
        deps.signal,
      );
      explainTurn.onText((delta) => onEvent?.({ type: 'text', delta }));
      const explain = await explainTurn.finalMessage();
      await meterAiUsage(deps.meter, explain.model ?? model, 'chat', explain.usage, {
        provider: explain.provider,
        logExtra: { iteration: i, phase: 'explainer' },
      });
      const explainText = (
        explain.content.find((b): b is TextBlock => b.type === 'text')?.text ?? ''
      ).trim();
      onEvent?.({ type: 'proposal', proposal });
      return {
        finalText: explainText || lastText || 'Staged — review the card below.',
        readSummary,
        proposal,
        // A staged card IS the next action, so chips would compete with it.
        suggestions: [],
      };
    }
  }

  return {
    finalText: lastText
      ? `${lastText}\n\n(I ran out of steps — try a more specific request.)`
      : 'I ran out of steps — try a more specific request.',
    readSummary,
    proposal,
    suggestions: deriveSuggestions(signals),
  };
}
