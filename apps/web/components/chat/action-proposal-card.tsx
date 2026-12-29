'use client';

import { useState } from 'react';
import type { ReactNode } from 'react';
import type { WriteProposal, ChatMessagePayload, FileAction } from '@/lib/chat/types';
import { chooseAction } from '@/lib/chat/file-actions';
import { isEditable, type ProposalEdits } from '@/lib/chat/proposal-edits';
import { LocationPicker } from '@/components/inventory/location-picker';

type ReceiptPayload = Extract<ChatMessagePayload, { kind: 'receipt' }>;

interface Props {
  proposal: WriteProposal;
  receipt?: ReceiptPayload | null;
  /** The receipt row's sentence — shown on a confirmed action card, where it is
   *  the only place the outcome (a checked-in count, an invite's fallback link)
   *  is written down. */
  receiptText?: string | null;
  onConfirm: (selected?: FileAction[], roomId?: string | null, edits?: ProposalEdits) => void;
  onCancel: () => void;
  /** True while a chat request is in flight — disables the buttons so a
   *  double-click can't submit the proposal twice. */
  busy?: boolean;
}

export function ActionProposalCard({
  proposal,
  receipt,
  receiptText,
  onConfirm,
  onCancel,
  busy,
}: Props) {
  // Corrections the user has typed. `null` means "typed something that isn't a
  // usable number yet" — distinct from undefined ("no edit"), so Confirm can be
  // held rather than silently falling back to the staged value.
  const [edits, setEdits] = useState<ProposalEdits | null | undefined>(undefined);
  const invalidEdit = edits === null;
  // An add staged without a room asks for one right here, with the same chips
  // the manual add-item flow uses — one tap, no second message. Argus never
  // stalls the whole turn on the question (see buildAddInventoryProposal).
  const [pickedRoomId, setPickedRoomId] = useState<string | null>(null);
  const needsRoom = proposal.tool === 'add-inventory' && proposal.roomId == null;
  const missingRoom = needsRoom && pickedRoomId == null;
  const resolved =
    receipt != null &&
    (receipt.status === 'confirmed' ||
      receipt.status === 'cancelled' ||
      receipt.status === 'failed');

  // file-intake renders its own body + apply-row via FileIntakeBody
  if (proposal.tool === 'file-intake' && !resolved) {
    return (
      <div className="price-card">
        <h5>{titleFor(proposal)}</h5>
        <FileIntakeBody proposal={proposal} onConfirm={onConfirm} onCancel={onCancel} busy={busy} />
      </div>
    );
  }

  const confirmed =
    receipt?.status === 'confirmed' ? confirmedLabel(proposal, receipt, receiptText) : null;

  return (
    <div className="price-card">
      <h5>{titleFor(proposal)}</h5>
      {/* Before it resolves, a proposal carrying a quantity is editable in
          place: the model usually understands the intent and gets one number
          off, and cancelling to retype the whole request is a poor trade. Once
          resolved the card is history, so it renders read-only. */}
      {!resolved && isEditable(proposal) ? (
        <EditableBody proposal={proposal} onEdits={setEdits} disabled={busy} />
      ) : (
        bodyFor(proposal)
      )}
      {!resolved && needsRoom && (
        <div style={{ margin: '8px 0 2px' }}>
          <LocationPicker
            value={pickedRoomId}
            onChange={setPickedRoomId}
            label="Which room do these go in?"
          />
        </div>
      )}
      <div className="apply-row">
        {!resolved && (
          <>
            <button
              type="button"
              className="mini-btn ok"
              onClick={() => onConfirm(undefined, pickedRoomId, edits ?? undefined)}
              // `busy` is optional, so coerce before OR-ing: `busy ?? invalidEdit`
              // would ignore invalidEdit whenever busy is explicitly false.
              disabled={Boolean(busy) || invalidEdit || missingRoom}
            >
              Confirm
            </button>
            <button type="button" className="mini-btn" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
          </>
        )}
        {confirmed && (
          <span
            style={{
              fontSize: 12,
              color: confirmed.healthy ? 'var(--mint)' : 'var(--pm-ink-2)',
              fontWeight: 600,
            }}
          >
            {confirmed.text}
          </span>
        )}
        {receipt?.status === 'cancelled' && (
          <span style={{ fontSize: 12, color: 'var(--pm-ink-3)' }}>Cancelled</span>
        )}
        {receipt?.status === 'failed' && (
          <span style={{ fontSize: 12, color: 'var(--rose)' }}>
            Failed — {receipt.error ?? 'temporary failure'}
          </span>
        )}
      </div>
    </div>
  );
}

const ACTION_META: Record<FileAction, { label: string; icon: ReactNode }> = {
  'create-invoice': {
    label: 'Create invoice',
    icon: (
      <svg
        viewBox="0 0 24 24"
        width={16}
        height={16}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ flex: 'none' }}
      >
        <path d="M6 3h9l3 3v15H6z" />
        <path d="M9 9h6M9 13h6M9 17h4" />
      </svg>
    ),
  },
  'save-receipt': {
    label: 'Save receipt',
    icon: (
      <svg
        viewBox="0 0 24 24"
        width={16}
        height={16}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ flex: 'none' }}
      >
        <path d="M4 3h16v18l-3-2-2 2-2-2-2 2-2-2-3 2V3z" />
        <path d="M9 9h6M9 13h4" />
      </svg>
    ),
  },
  'add-inventory': {
    label: 'Add to inventory',
    icon: (
      <svg
        viewBox="0 0 24 24"
        width={16}
        height={16}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ flex: 'none' }}
      >
        <path d="M3 7l9-4 9 4v10l-9 4-9-4V7z" />
        <path d="M3 7l9 4 9-4" />
        <path d="M12 11v10" />
      </svg>
    ),
  },
  ignore: {
    label: 'Ignore — keep as context',
    icon: (
      <svg
        viewBox="0 0 24 24"
        width={16}
        height={16}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ flex: 'none' }}
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M4.93 4.93l14.14 14.14" />
      </svg>
    ),
  },
};

function FileIntakeBody({
  proposal,
  onConfirm,
  onCancel,
  busy,
}: {
  proposal: Extract<WriteProposal, { tool: 'file-intake' }>;
  onConfirm: (selected: FileAction[], roomId?: string | null) => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  const [selected, setSelected] = useState<FileAction[]>(proposal.suggested);
  const [roomId, setRoomId] = useState<string | null>(null);
  // A click means "I want this action" (radio-ish for the exclusive choices,
  // add-on for add-inventory) — never a raw toggle that could empty the
  // selection or strand the user on `ignore`. See chooseAction.
  const choose = (a: FileAction) => setSelected((cur) => chooseAction(cur, a));
  const isDisabled = (a: FileAction) => a === 'add-inventory' && selected.includes('save-receipt');
  const count = selected.filter((a) => a !== 'ignore').length;
  // Stocking items needs a confirmed room (PM-168) — the server refuses without one.
  const needsRoom = selected.includes('add-inventory');
  return (
    <div className="file-intake">
      {proposal.summary.lineItemCount ? (
        <div className="price-row">{proposal.summary.lineItemCount} line items detected</div>
      ) : null}
      <div className="fi-actions">
        {proposal.available.map((a) => (
          <button
            key={a}
            type="button"
            className={`fi-act ${selected.includes(a) ? 'on' : ''}`}
            onClick={() => choose(a)}
            disabled={!!busy || isDisabled(a)}
          >
            {ACTION_META[a].icon}
            <span>{ACTION_META[a].label}</span>
          </button>
        ))}
      </div>
      {needsRoom && (
        <div style={{ margin: '8px 0 2px' }}>
          <LocationPicker
            value={roomId}
            onChange={setRoomId}
            label="Which room do these items go in?"
          />
        </div>
      )}
      <div className="apply-row">
        <button
          type="button"
          className="mini-btn ok"
          onClick={() => onConfirm(selected, roomId)}
          disabled={!!busy || selected.length === 0 || (needsRoom && roomId == null)}
        >
          Confirm
        </button>
        <button type="button" className="mini-btn" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        {count > 0 && <span className="fi-count">{count} selected</span>}
      </div>
    </div>
  );
}

// The confirm route's stand-in receipt content until the action's own sentence
// is patched in (app/api/chat/proposals/[messageId]/confirm/route.ts).
const PROCESSING_PLACEHOLDER = '✓ Processing…';

/**
 * A bespoke tool's outcome is its title; an action's is the sentence its confirm
 * returned (the checked-in count, an invite's fallback link), so that is what the
 * confirmed pill carries for an envelope. Only a sentence with a check mark
 * claims a write: one without (a confirm that found nothing to change) is shown
 * as it is, not healthy, and never says the user's edits were applied.
 */
function confirmedLabel(
  proposal: WriteProposal,
  receipt: ReceiptPayload,
  receiptText?: string | null,
): { text: string; healthy: boolean } {
  const sentence =
    proposal.tool === 'action' && receiptText && receiptText !== PROCESSING_PLACEHOLDER
      ? receiptText
      : null;
  if (sentence && !sentence.startsWith('✓')) return { text: sentence, healthy: false };
  if (!receipt.edited) return { text: sentence ?? '✓ Confirmed', healthy: true };
  return {
    text: sentence ? `${sentence} (with your edits)` : '✓ Confirmed with your edits',
    healthy: true,
  };
}

function titleFor(p: WriteProposal): string {
  switch (p.tool) {
    case 'action':
      return p.display.title;
    case 'add-inventory':
      return `Add ${p.items.length} item${p.items.length === 1 ? '' : 's'}${p.roomName ? ` to ${p.roomName}` : ''}`;
    case 'remember':
      return 'Remember this';
    case 'forget':
      return 'Forget this note';
    case 'adjust-quantity':
      return `Adjust ${p.itemName}`;
    case 'move-stock':
      // No quantity here: the body owns it (editable while live), and a title
      // that baked in the staged number contradicted the field beneath it.
      return `Move ${p.itemName} to ${p.toRoomName}`;
    case 'soft-remove-item':
      return `Remove ${p.itemName}`;
    case 'snooze-rec':
      return `Snooze ${p.humanLabel}`;
    case 'unsnooze-rec':
      return `Wake up ${p.humanLabel}`;
    case 'dismiss-rec':
      return `Dismiss ${p.humanLabel}`;
    case 'accept-rec':
      return `Accept ${p.humanLabel}`;
    case 'set-optimization-mode':
      return `Set optimization mode to ${p.newMode}`;
    case 'confirm-invoice':
      return `Confirm ${p.lines.length} line${p.lines.length === 1 ? '' : 's'} from ${p.vendorName}`;
    case 'add-vendor':
      return `Add ${p.name} to vendors`;
    case 'remove-vendor':
      return `Remove ${p.vendorName} from vendors`;
    case 'edit-inventory':
      return `Edit ${p.itemName}`;
    case 'find-savings':
      return p.scope === 'item'
        ? `Find savings for ${p.itemName}`
        : 'Find savings across inventory';
    case 'file-intake':
      return p.summary.vendorName
        ? `${p.summary.vendorName}${p.summary.total != null ? ` · $${p.summary.total.toFixed(2)}` : ''}`
        : 'Attached file';
  }
}

/**
 * A number on a staged proposal, editable in place.
 *
 * Keeps the raw string so a half-typed value ("-", "") doesn't snap back to the
 * staged number mid-keystroke; reports `null` upward for anything not yet a
 * usable integer, which holds Confirm rather than quietly submitting the
 * original. The server re-validates regardless (lib/chat/proposal-edits.ts) —
 * this only keeps the user out of an obviously-doomed confirm.
 */
function NumberField({
  label,
  value,
  min,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  min?: number;
  disabled?: boolean;
  onChange: (n: number | null) => void;
}) {
  const [text, setText] = useState(String(value));
  return (
    <input
      className="proposal-edit__input"
      type="number"
      inputMode="numeric"
      step={1}
      min={min}
      aria-label={label}
      value={text}
      disabled={disabled}
      onChange={(e) => {
        const next = e.target.value;
        setText(next);
        const n = Number(next);
        const usable = next.trim() !== '' && Number.isInteger(n) && (min === undefined || n >= min);
        onChange(usable ? n : null);
      }}
    />
  );
}

function EditableBody({
  proposal,
  onEdits,
  disabled,
}: {
  proposal: WriteProposal;
  onEdits: (e: ProposalEdits | null | undefined) => void;
  disabled?: boolean;
}) {
  if (proposal.tool === 'adjust-quantity') {
    return (
      <div className="price-row proposal-edit">
        <span className="proposal-edit__label">Change by</span>
        <NumberField
          label={`Change ${proposal.itemName} by`}
          value={proposal.delta}
          disabled={disabled}
          // A delta of 0 would write a no-op ledger row, so it is not a usable
          // value even though it parses.
          onChange={(n) =>
            onEdits(n === null || n === 0 ? null : { tool: 'adjust-quantity', delta: n })
          }
        />
        <span className="proposal-edit__suffix">({proposal.reason})</span>
      </div>
    );
  }

  if (proposal.tool === 'move-stock') {
    return <MoveStockBody proposal={proposal} onEdits={onEdits} disabled={disabled} />;
  }

  if (proposal.tool === 'add-inventory') {
    return <AddInventoryEditor proposal={proposal} onEdits={onEdits} disabled={disabled} />;
  }

  if (proposal.tool === 'action') {
    return <ActionBody proposal={proposal} onEdits={onEdits} disabled={disabled} />;
  }

  return bodyFor(proposal);
}

type ActionEnvelope = Extract<WriteProposal, { tool: 'action' }>;

/**
 * The generic action envelope's body, live or resolved. The card renders
 * `display` and nothing else — it never dispatches on `kind`, which is what
 * lets a new server-side action ship without a client release. A display row
 * that is the static twin of an editable number is dropped in favour of that
 * number (a field while live, the staged value once resolved — an edit shows
 * in the receipt sentence, not here), so the card never shows two quantities
 * that could disagree. A row is a number's twin when its label, case-folded,
 * is the number's label or its payload key: builders name the row after the
 * field they stage ("Quantity") and the number after what the user corrects
 * ("Quantity received"), and the key is the one identity both share.
 */
function ActionBody({
  proposal,
  onEdits,
  disabled,
}: {
  proposal: ActionEnvelope;
  /** Present while the card is live; absent renders read-only. */
  onEdits?: (e: ProposalEdits | null | undefined) => void;
  disabled?: boolean;
}) {
  const numbers = proposal.numbers ?? [];
  // A builder never repeats an editable number among its rows (ActionProposal),
  // so a live card is the rows plus a field per number, and a resolved card the
  // rows plus each number as a plain line.
  const staticRows = onEdits
    ? proposal.display.rows
    : [
        ...proposal.display.rows,
        ...numbers.map((n) => ({ label: n.label, value: String(n.value) })),
      ];
  return (
    <>
      {staticRows.map((r, i) => (
        <div className="price-row" key={`${r.label}-${i}`}>
          <div className="price-vendor">{r.label}</div>
          <div className="p mono">{r.value}</div>
        </div>
      ))}
      {onEdits && <ActionNumberFields numbers={numbers} onEdits={onEdits} disabled={disabled} />}
      {proposal.display.consequence && (
        <div className="price-row" style={{ fontSize: 11, color: 'var(--pm-ink-3)' }}>
          {proposal.display.consequence}
        </div>
      )}
    </>
  );
}

function ActionNumberFields({
  numbers,
  onEdits,
  disabled,
}: {
  numbers: NonNullable<ActionEnvelope['numbers']>;
  onEdits: (e: ProposalEdits | null | undefined) => void;
  disabled?: boolean;
}) {
  // Every declared number travels on each edit, touched or not, keyed the way
  // the confirm route re-applies them (payload[key]) — a partial map would make
  // the server guess which staged values the user meant to keep.
  const [values, setValues] = useState<Record<string, number | null>>(() =>
    Object.fromEntries(numbers.map((n) => [n.key, n.value])),
  );
  const update = (key: string, n: number | null) => {
    const next = { ...values, [key]: n };
    setValues(next);
    onEdits(
      Object.values(next).some((v) => v === null)
        ? null
        : { tool: 'action', numbers: next as Record<string, number> },
    );
  };
  return (
    <>
      {numbers.map((n) => (
        <div className="price-row proposal-edit" key={n.key}>
          <span className="proposal-edit__label">{n.label}</span>
          <NumberField
            label={n.label}
            value={n.value}
            min={n.min}
            disabled={disabled}
            onChange={(v) => update(n.key, v)}
          />
        </div>
      ))}
    </>
  );
}

/**
 * The move-stock body, live or resolved. One component for both so the
 * quantity always sits in the same slot: a NumberField while the card can
 * still be edited, plain text once it is history.
 */
function MoveStockBody({
  proposal,
  onEdits,
  disabled,
}: {
  proposal: Extract<WriteProposal, { tool: 'move-stock' }>;
  /** Present while the card is live; absent renders read-only. */
  onEdits?: (e: ProposalEdits | null | undefined) => void;
  disabled?: boolean;
}) {
  return (
    <div className="price-row proposal-edit">
      <span className="proposal-edit__label">Move</span>
      {onEdits ? (
        <NumberField
          label={`Units of ${proposal.itemName} to move`}
          value={proposal.quantity}
          min={1}
          disabled={disabled}
          onChange={(n) => onEdits(n === null ? null : { tool: 'move-stock', quantity: n })}
        />
      ) : (
        <span className="p mono">{proposal.quantity} units</span>
      )}
      <span className="proposal-edit__suffix">
        {proposal.fromRoomName} → {proposal.toRoomName}
      </span>
    </div>
  );
}

function AddInventoryEditor({
  proposal,
  onEdits,
  disabled,
}: {
  proposal: Extract<WriteProposal, { tool: 'add-inventory' }>;
  onEdits: (e: ProposalEdits | null | undefined) => void;
  disabled?: boolean;
}) {
  // One quantity per staged line, positionally aligned — the server rejects a
  // list whose length stops matching, so this can never mis-assign silently.
  const [quantities, setQuantities] = useState<(number | null)[]>(() =>
    proposal.items.map((it) => it.quantity),
  );
  const update = (index: number, n: number | null) => {
    const next = quantities.map((q, i) => (i === index ? n : q));
    setQuantities(next);
    onEdits(
      next.some((q) => q === null) ? null : { tool: 'add-inventory', quantities: next as number[] },
    );
  };
  return (
    <>
      {proposal.items.map((it, i) => (
        <div className="price-row proposal-edit" key={`${it.name}-${i}`}>
          <div className="price-vendor">{it.name}</div>
          <NumberField
            label={`Quantity of ${it.name}`}
            value={it.quantity}
            min={0}
            disabled={disabled}
            onChange={(n) => update(i, n)}
          />
          <span className="proposal-edit__suffix">{it.unit}</span>
        </div>
      ))}
    </>
  );
}

function bodyFor(p: WriteProposal): ReactNode {
  switch (p.tool) {
    case 'action':
      return <ActionBody proposal={p} />;
    case 'add-inventory':
      return p.items.map((it, i) => (
        <div className="price-row" key={i}>
          <div className="price-vendor">{it.name}</div>
          <div className="p mono">
            {it.quantity} {it.unit}
          </div>
        </div>
      ));
    case 'adjust-quantity':
      return (
        <div className="price-row">
          <div>
            {p.delta > 0 ? `+${p.delta}` : p.delta} ({p.reason})
          </div>
        </div>
      );
    case 'move-stock':
      return <MoveStockBody proposal={p} />;
    case 'soft-remove-item':
      return <div className="price-row">Reason: {p.reason}</div>;
    case 'remember':
    case 'forget':
      return <div className="price-row">{p.content}</div>;
    case 'snooze-rec':
      return <div className="price-row">Until {new Date(p.until).toLocaleDateString()}</div>;
    case 'unsnooze-rec':
      return <div className="price-row">Returns to active immediately.</div>;
    case 'dismiss-rec':
      return p.note ? <div className="price-row">Note: {p.note}</div> : null;
    case 'accept-rec': {
      // Vendor side-effect subtitle: set / change / omit
      let vendorLine: ReactNode = null;
      if (p.suggestedVendor && p.suggestedVendor !== p.currentVendor) {
        vendorLine = p.currentVendor ? (
          <div className="price-row" style={{ fontStyle: 'italic' }}>
            Changes primary vendor from {p.currentVendor} to {p.suggestedVendor}.
          </div>
        ) : (
          <div className="price-row" style={{ fontStyle: 'italic' }}>
            Sets {p.suggestedVendor} as the primary vendor for this item.
          </div>
        );
      }
      return (
        <>
          {p.note ? <div className="price-row">Note: {p.note}</div> : null}
          {vendorLine}
        </>
      );
    }
    case 'set-optimization-mode':
      return null;
    case 'confirm-invoice':
      return (
        <>
          {p.lines.slice(0, 6).map((l) => (
            <div className="price-row" key={l.inventoryItemId}>
              <div className="price-vendor">{l.displayName}</div>
              <div className="p mono">+{l.quantity}</div>
            </div>
          ))}
          {p.lines.length > 6 && (
            <div className="price-row" style={{ fontSize: 11, color: 'var(--pm-ink-3)' }}>
              + {p.lines.length - 6} more line{p.lines.length - 6 === 1 ? '' : 's'}
            </div>
          )}
        </>
      );
    case 'add-vendor':
      return p.website ? <div className="price-row">{p.website}</div> : null;
    case 'remove-vendor':
      return null;
    case 'edit-inventory': {
      const fmt = (v: string | number | null | undefined): string => {
        if (v === null || v === undefined || v === '') return '—';
        return typeof v === 'number' ? String(v) : v;
      };
      return (
        <>
          {Object.entries(p.diff).map(([field, change]) => {
            const c = change as { from: string | number | null; to: string | number };
            return (
              <div className="price-row" key={field}>
                <div className="price-vendor">{field}</div>
                <div className="p mono">
                  <span style={{ textDecoration: 'line-through', opacity: 0.6 }}>
                    {fmt(c.from)}
                  </span>
                  {' → '}
                  <strong>{fmt(c.to)}</strong>
                </div>
              </div>
            );
          })}
        </>
      );
    }
    case 'find-savings':
      return (
        <div className="price-row">
          {p.scope === 'item'
            ? 'Research a cheaper vendor for this item (live web search).'
            : `Scan ${p.eligibleCount} item${p.eligibleCount === 1 ? '' : 's'} for cheaper vendors (live web search).`}
        </div>
      );
    case 'file-intake':
      return null;
  }
}
