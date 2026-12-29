// Builds the prior-turn message array replayed to Claude so Argus is stateful
// across a session. Maps persisted chat_messages rows into the alternating
// user/assistant shape the Anthropic API requires.
//
// Why this is non-trivial:
//   - Receipts are separate assistant rows, so a confirm flow produces two
//     assistant rows in a row ("here's what I'll do" + "✓ Confirmed"). The
//     API requires strict user/assistant alternation, so we collapse runs of
//     the same role into one message.
//   - The conversation must start with a user message.
//   - We only replay the user-visible text, not the internal tool_use /
//     tool_result blocks from prior turns — the text is enough context and
//     keeps the token budget bounded.
//   - A file a user attached on an earlier turn must stay readable on later
//     turns (otherwise Argus "forgets" the image as soon as you follow up). The
//     file bytes aren't stored on the row, so the caller re-downloads them and
//     passes vision blocks in `attachmentBlocks`, keyed by the stored
//     attachment path; we re-inject them into that user message. The blocks
//     persist for the life of the thread — a new chat is a new thread with no
//     prior rows, so it naturally starts clean.
import type { AnthropicMessage } from './loop';
import type { AnthropicBlock } from './anthropic-stream';
import type { ChatMessagePayload } from './types';

export interface StoredChatRow {
  role: 'user' | 'assistant';
  content: string | null;
  payload: ChatMessagePayload;
}

/** The storage path of a file attached on a user turn, or null. */
export function rowAttachmentPath(payload: ChatMessagePayload): string | null {
  if (payload?.kind === 'turn' && payload.attachment) return payload.attachment.path;
  return null;
}

// Cap how many prior messages we replay. The loop's own multi-iteration
// tool calls add more on top, and max_tokens is 4096, so an unbounded thread
// would eventually overflow. 30 covers a long working session.
export const MAX_HISTORY_MESSAGES = 30;

interface MappedRow {
  role: 'user' | 'assistant';
  text: string;
  /** Vision blocks re-injected for a file this user turn attached (may be empty). */
  vision: AnthropicBlock[];
}

/**
 * Convert persisted rows (oldest-first) into Claude-ready prior turns.
 * Does NOT include the current user message — the loop appends that.
 * Guarantees: starts with a user turn, alternates roles, ends with assistant.
 *
 * `attachmentBlocks` maps a stored attachment path → the vision block(s) to
 * replay for the user turn that attached it, so earlier files stay readable on
 * later turns. When omitted (or a path is absent), history is text-only and a
 * message's content stays a plain string — byte-identical to the pre-attachment
 * behavior, which keeps the cross-turn cache prefix matching.
 */
export function buildClaudeHistory(
  rows: StoredChatRow[],
  attachmentBlocks?: Map<string, AnthropicBlock[]>,
): AnthropicMessage[] {
  // 1. Map to {role, text, vision}, dropping rows with neither text nor a file.
  const mapped: MappedRow[] = [];
  for (const r of rows) {
    const text = (r.content ?? '').trim();
    const path = r.role === 'user' ? rowAttachmentPath(r.payload) : null;
    const vision = path ? (attachmentBlocks?.get(path) ?? []) : [];
    if (!text && vision.length === 0) continue;
    mapped.push({ role: r.role, text, vision });
  }

  // 2. Collapse consecutive same-role messages (receipts produce back-to-back
  //    assistant rows; the API rejects non-alternating roles). Merge text the
  //    same way as before and concatenate any vision blocks.
  const collapsed: MappedRow[] = [];
  for (const m of mapped) {
    const last = collapsed[collapsed.length - 1];
    if (last?.role === m.role) {
      last.text = last.text && m.text ? `${last.text}\n\n${m.text}` : last.text || m.text;
      last.vision = [...last.vision, ...m.vision];
    } else {
      collapsed.push({ ...m, vision: [...m.vision] });
    }
  }

  // 3. Must start with a user turn.
  while (collapsed.length > 0 && collapsed[0]!.role === 'assistant') collapsed.shift();

  // 4. Window to the most recent N, then re-ensure we still start with user
  //    (slicing could have cut to an assistant-first window).
  let windowed = collapsed.slice(-MAX_HISTORY_MESSAGES);
  while (windowed.length > 0 && windowed[0]!.role === 'assistant') windowed = windowed.slice(1);

  // Note: history may end with a user turn (e.g. a prior turn whose assistant
  // reply didn't persist, or a thread of only user messages). runChatTurn
  // merges the incoming user message into a trailing user turn rather than
  // appending a second consecutive user turn, so alternation is preserved.
  //
  // Content stays a plain string when there are no vision blocks (unchanged);
  // with a replayed file it becomes [image/doc…, text] so Claude sees the file.
  return windowed.map((m) => {
    if (m.vision.length === 0) return { role: m.role, content: m.text };
    const blocks: AnthropicBlock[] = [...m.vision];
    if (m.text) blocks.push({ type: 'text', text: m.text });
    return { role: m.role, content: blocks };
  });
}
