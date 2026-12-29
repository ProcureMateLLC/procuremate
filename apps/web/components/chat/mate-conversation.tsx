'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { I } from '@/components/design/icons';
import { Tooltip } from '@/components/ui/tooltip';
import type {
  WriteProposal,
  ChatMessagePayload,
  FileAction,
  FollowUpDestination,
} from '@/lib/chat/types';
import { activityLabel, buildReadTrace } from '@/lib/chat/activity-labels';
import type { ProposalEdits } from '@/lib/chat/proposal-edits';
import { ActionProposalCard } from '@/components/chat/action-proposal-card';
import type { StoredMessage, UseMateChat } from '@/components/chat/use-mate-chat';
import { attachmentFromClipboard, CHAT_ATTACHMENT_ACCEPT } from '@/lib/chat/clipboard';
import { safeHttpUrl } from '@/lib/buy/safe-url';

/** A receipt row as the card needs it: the payload plus the sentence it carries. */
interface ReceiptRow {
  payload: Extract<ChatMessagePayload, { kind: 'receipt' }>;
  content: string;
}

interface ConversationStats {
  skus: number;
  suppliers: number;
  invoicesThisMonth: number;
}

interface MateConversationProps {
  chat: UseMateChat;
  stats?: ConversationStats;
  /** The `/ai` page renders the conversation header; embedded uses say false. */
  showHeader?: boolean;
  /** The dropdown uses the top search bar as its composer, so it hides this. */
  showComposer?: boolean;
}

export function relTime(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return 'just now';
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return `${d}d ago`;
}

/**
 * The Mate conversation column — message list, proposal cards, composer.
 * Purely presentational: all state and network calls live in `useMateChat`.
 */
export function MateConversation({
  chat,
  stats,
  showHeader = true,
  showComposer = true,
}: MateConversationProps) {
  const {
    messages,
    busy,
    loadingThread,
    error,
    creditExhausted,
    draft,
    setDraft,
    activeTitle,
    activeId,
    streaming,
    activity,
    attachment,
    attaching,
  } = chat;
  const chatRef = useRef<HTMLDivElement>(null);
  const lastThreadRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Pin to the newest message. Switching threads jumps instantly (no long
  // animated scroll through a freshly loaded history); a new turn in the open
  // thread glides down. Honors prefers-reduced-motion.
  useEffect(() => {
    const el = chatRef.current;
    if (!el) return;
    const threadChanged = lastThreadRef.current !== activeId;
    lastThreadRef.current = activeId;
    const reduce =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({
        top: el.scrollHeight,
        behavior: threadChanged || reduce ? 'auto' : 'smooth',
      });
    } else {
      // Environments without smooth scrollTo (e.g. jsdom) still pin to newest.
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, busy, activeId]);

  // Paste a screenshot straight into the composer — same staging path as the
  // paperclip. Text pastes fall through untouched (see attachmentFromClipboard).
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const file = attachmentFromClipboard(e.clipboardData);
    if (!file) return;
    e.preventDefault();
    void chat.attachFile(file);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!attaching && (draft.trim() || attachment)) void chat.send();
    }
  };

  const subtitleParts = stats
    ? [
        `${stats.skus} ${stats.skus === 1 ? 'SKU' : 'SKUs'}`,
        `${stats.suppliers} ${stats.suppliers === 1 ? 'supplier' : 'suppliers'}`,
        `${stats.invoicesThisMonth} ${stats.invoicesThisMonth === 1 ? 'invoice' : 'invoices'} this month`,
      ]
    : [];

  const welcome =
    stats?.skus === 0
      ? 'Welcome. Tell me what\'s on your shelf — type a list like "50 toothbrushes, 30 shampoos" and I\'ll add them to inventory.'
      : 'Hi. I can add inventory from natural language, find savings, and review invoices. Tell me what you need — I’ll propose it and you confirm before anything saves.';

  // The row's sentence travels with the payload: for an action envelope the
  // card shows it, since it is where the outcome is written down.
  const receiptFor = (proposalMessageId: string): ReceiptRow | null => {
    for (const msg of messages) {
      if (msg.payload?.kind === 'receipt' && msg.payload.proposalRef === proposalMessageId) {
        return { payload: msg.payload, content: msg.content };
      }
    }
    return null;
  };

  return (
    <section className="ai-conv">
      {showHeader && (
        <header className="ai-conv-head">
          <div className="ai-conv-mark">
            <Image src="/brand/icon-aqua.png" alt="" width={22} height={22} priority />
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="ai-conv-title">{activeTitle}</div>
            {subtitleParts.length > 0 && (
              <div className="ai-conv-sub">
                Working on{' '}
                {subtitleParts.map((part, i) => (
                  <span key={part}>
                    <b>{part}</b>
                    {i < subtitleParts.length - 1 ? ' · ' : ''}
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="ai-conv-status">live</div>
        </header>
      )}

      {error && (
        <div className="mate-error" role="alert">
          <span className="mate-error__msg">{error}</span>
          {/* Credit exhaustion (402) can't be retried — it needs money, not another
              attempt — so pair the problem with its action: a link straight to the
              buy-credit surface. Never a dead end. */}
          {creditExhausted ? (
            <Link className="mate-error__retry" href="/settings/ai-usage">
              Add credit
            </Link>
          ) : (
            /* Only rendered when there is genuinely a turn to replay — see
               useMateChat.retry. A failed turn used to be a dead end: the reply
               bubble vanished, the question stayed, and nothing offered a way on. */
            chat.retry && (
              <button
                type="button"
                className="mate-error__retry"
                disabled={busy}
                onClick={() => chat.retry?.()}
              >
                Try again
              </button>
            )
          )}
        </div>
      )}

      <div className="ai-chat" ref={chatRef}>
        {messages.length === 0 && !loadingThread && (
          <div className="msg ai">
            <div className="msg-avatar">
              <Image src="/brand/icon-aqua.png" alt="" width={18} height={18} />
            </div>
            <div className="msg-body">
              <div className="bubble">{welcome}</div>
            </div>
          </div>
        )}
        {messages
          .filter((m) => m.payload?.kind !== 'receipt')
          .map((m, i, shown) => (
            <Bubble
              key={m.id}
              m={m}
              busy={busy}
              receiptFor={receiptFor}
              onConfirm={(id, sel, roomId, edits) =>
                void chat.confirmProposal(id, sel, roomId, edits)
              }
              onCancel={(id) => void chat.cancelProposal(id)}
              // Only the newest reply offers next actions. Older turns' chips
              // describe a workspace state that has since moved on, and a column
              // of stale offers is exactly the menu the product avoids.
              onSuggest={i === shown.length - 1 ? (prompt) => void chat.send(prompt) : undefined}
              onOpenDestination={chat.openDestination ?? (() => undefined)}
            />
          ))}
        {activity && (
          <div className="msg ai">
            <div className="msg-avatar">
              <Image src="/brand/icon-aqua.png" alt="" width={18} height={18} />
            </div>
            <div className="msg-body">
              <div className="bubble" style={{ fontSize: 12.5, color: 'var(--pm-ink-3)' }}>
                {activityLabel(activity)}
              </div>
            </div>
          </div>
        )}
        {(busy || loadingThread) && !activity && (
          <div className="msg ai">
            <div className="msg-avatar">
              <Image src="/brand/icon-aqua.png" alt="" width={18} height={18} />
            </div>
            <div className="msg-body">
              <div
                className="bubble"
                style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}
              >
                <Dot />
                <Dot delay={0.15} />
                <Dot delay={0.3} />
              </div>
            </div>
          </div>
        )}
      </div>

      {showComposer && (
        <div className="ai-composer">
          {/* Hidden file picker — triggered by the paperclip button */}
          <input
            ref={fileInputRef}
            type="file"
            accept={CHAT_ATTACHMENT_ACCEPT}
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void chat.attachFile(file);
              // Reset so the same file can be re-picked after clearing
              e.target.value = '';
            }}
          />
          <div className="composer-box">
            {/* Attachment chip — shown when a file is staged or being uploaded */}
            {(attachment ?? attaching) && (
              <div className="composer-chip-row">
                {attaching ? (
                  <span className="composer-chip composer-chip--pending">Attaching…</span>
                ) : attachment ? (
                  <span className="composer-chip">
                    <span className="composer-chip__name">{attachment.name}</span>
                    <Tooltip label="Remove attachment">
                      <button
                        type="button"
                        className="composer-chip__remove"
                        aria-label="Remove attachment"
                        onClick={() => chat.clearAttachment()}
                      >
                        ✕
                      </button>
                    </Tooltip>
                  </span>
                ) : null}
              </div>
            )}
            <textarea
              placeholder="Tell me what you have — e.g. '50 toothbrushes, 30 shampoos, 20 razors'"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              rows={3}
              disabled={busy}
            />
            <div className="composer-actions">
              <div className="left">
                {/* Paperclip — attach a file */}
                <button
                  type="button"
                  className="ic-btn pm-ico-label"
                  aria-label="Attach file"
                  disabled={busy || attaching}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <svg
                    viewBox="0 0 24 24"
                    width={16}
                    height={16}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.6}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                  </svg>
                  <span>Attach</span>
                </button>
              </div>
              <div className="right">
                {streaming ? (
                  <button type="button" className="send" onClick={() => chat.stop()}>
                    Stop
                  </button>
                ) : (
                  <button
                    type="button"
                    className="send"
                    disabled={(!draft.trim() && !attachment) || busy || attaching}
                    onClick={() => void chat.send()}
                  >
                    {I.send} Send
                  </button>
                )}
              </div>
            </div>
          </div>
          <div
            style={{ fontSize: 10.5, color: 'var(--pm-ink-3)', textAlign: 'center', marginTop: 8 }}
          >
            Nothing saves until you confirm. Press <span className="kbd">⏎</span> to send ·{' '}
            <span className="kbd">⇧⏎</span> for newline.
          </div>
        </div>
      )}
    </section>
  );
}

/** Flatten ReactMarkdown link children (string | number | array) to plain text. */
function flattenText(node: ReactNode): string {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join('');
  return '';
}

/** A friendly vendor label: the link's own text when it isn't just the bare URL
 *  echoed back, otherwise the registrable host (beverages2u.com → "Beverages2u"). */
export function vendorLabel(href: string, childText: string): string {
  const text = childText.trim();
  if (text && text !== href && !/^https?:\/\//i.test(text)) return text;
  try {
    const host = new URL(href).hostname.replace(/^www\./, '');
    const main = host.split('.')[0] ?? host;
    return main.charAt(0).toUpperCase() + main.slice(1);
  } catch {
    return text || href;
  }
}

/* Render any link in an AI answer as a compact vendor chip instead of a raw URL.
 * Consecutive links (multiple priced sources) flow into a scannable row since the
 * chips are inline-flex. Opens in a new tab so the user never leaves the chat. */
function MateLink({ href, children }: { href?: string; children?: ReactNode }) {
  // Model output is untrusted: only an absolute http(s) URL becomes a chip
  // (lib/buy/safe-url.ts is the app's one link allowlist). Anything else —
  // mailto:, a relative path — renders as the plain text it came with.
  const safe = safeHttpUrl(href);
  if (!safe) return <>{children}</>;
  return (
    <a className="mate-link" href={safe} target="_blank" rel="noopener noreferrer">
      <span className="mate-link__label">{vendorLabel(safe, flattenText(children))}</span>
      <svg
        viewBox="0 0 24 24"
        width={12}
        height={12}
        fill="none"
        stroke="currentColor"
        strokeWidth={2.2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M7 17 17 7" />
        <path d="M9 7h8v8" />
      </svg>
    </a>
  );
}

const MARKDOWN_COMPONENTS: Components = { a: MateLink };

function Bubble({
  m,
  busy,
  receiptFor,
  onConfirm,
  onCancel,
  onSuggest,
  onOpenDestination,
}: {
  m: StoredMessage;
  busy: boolean;
  receiptFor: (proposalMessageId: string) => ReceiptRow | null;
  onConfirm: (
    messageId: string,
    selected?: FileAction[],
    roomId?: string | null,
    edits?: ProposalEdits,
  ) => void;
  onCancel: (messageId: string) => void;
  /** Undefined on every turn but the newest, which hides its stale chips. */
  onSuggest?: (prompt: string) => void;
  onOpenDestination: (destination: FollowUpDestination) => void;
}) {
  const proposal: WriteProposal | undefined =
    m.payload?.kind === 'turn' ? m.payload.proposal : undefined;
  const receipt = receiptFor(m.id);
  // Every turn already persists which reads it ran; until now nothing rendered
  // it. Showing it makes a grounded answer visibly grounded — the user can see
  // Argus checked the shelf rather than guessed.
  const trace = m.payload?.kind === 'turn' ? buildReadTrace(m.payload.readSummary ?? []) : [];
  // Chips come from the engine reads this turn ran (lib/chat/suggestions.ts).
  // A staged proposal card already IS the next action, so chips stand down
  // rather than compete with the Confirm button.
  const suggestions =
    onSuggest && m.payload?.kind === 'turn' && !m.payload.proposal
      ? (m.payload.suggestions ?? [])
      : [];

  return (
    <div className={`msg ${m.role === 'user' ? 'me' : 'ai'}`}>
      {m.role !== 'user' && (
        <div className="msg-avatar">
          <Image src="/brand/icon-aqua.png" alt="" width={18} height={18} />
        </div>
      )}
      <div className="msg-body">
        <div className="bubble">
          {m.role === 'user' ? (
            m.content
          ) : (
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={MARKDOWN_COMPONENTS}
              disallowedElements={['img']}
            >
              {m.content}
            </ReactMarkdown>
          )}
        </div>
        {trace.length > 0 && (
          <div className="mate-trace">
            {trace.map((label) => (
              <span key={label} className="mate-trace__item">
                {label}
              </span>
            ))}
          </div>
        )}
        {proposal && (
          <ActionProposalCard
            proposal={proposal}
            receipt={receipt?.payload ?? null}
            receiptText={receipt?.content ?? null}
            busy={busy}
            onConfirm={(sel, roomId, edits) => onConfirm(m.id, sel, roomId, edits)}
            onCancel={() => onCancel(m.id)}
          />
        )}
        {suggestions.length > 0 && (
          <div className="mate-suggests">
            {suggestions.map((s) => (
              <button
                key={s.prompt}
                type="button"
                // The space lives in the STATIC quasi, not inside the ternary:
                // prettier-plugin-tailwindcss strips a leading space from the
                // conditional, which silently produced "mate-suggestis-move" —
                // losing the base class too, so move chips rendered as bare
                // unstyled buttons with no violet accent.
                className={`mate-suggest ${s.tone === 'move' ? 'is-move' : ''}`}
                disabled={busy}
                onClick={() =>
                  s.destination ? onOpenDestination(s.destination) : onSuggest?.(s.prompt)
                }
              >
                {s.label}
              </button>
            ))}
          </div>
        )}
        <div className="msg-meta">{relTime(m.created_at)}</div>
      </div>
    </div>
  );
}

function Dot({ delay = 0 }: { delay?: number }) {
  return (
    <span
      style={{
        display: 'inline-block',
        width: 6,
        height: 6,
        borderRadius: 50,
        background: 'var(--pm-ink-3)',
        animation: `aipulse 1s ${delay}s infinite ease-in-out`,
      }}
    />
  );
}
