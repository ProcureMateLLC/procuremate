'use client';

import { useState } from 'react';
import type { HubRunGroup, HubRunRequestLine } from '@/lib/requests/hub-run';
import { relativeAge } from '@/lib/requests/relative-age';
import { DenyReasonDialog } from './deny-reason-dialog';

/**
 * The approver's inbox (PM-346) — asks grouped by the building doing the asking.
 *
 * Grouped that way because that's how the work arrives: one satellite pings you
 * with four things, not four satellites with one each. Clearing a building at a
 * time matches the actual job, and the longest wait leads.
 *
 * Every row carries your own stock, so the call is obvious without opening
 * anything: they want 12, you have 40, done. That number is also what decides
 * whether the row can be said yes to at all.
 *
 * Approve is one click. Deny costs a reason, deliberately — a bare no sends
 * people back to WhatsApp to ask why, and then we've lost the whole thing.
 *
 * Presentational: the caller owns the mutations, so this stays testable and the
 * pure run logic (`buildHubRun`) stays the only place that decides anything.
 */
export function RequestsLedger({
  groups,
  onApprove,
  onDeny,
  onBuyInstead,
}: {
  groups: HubRunGroup[];
  onApprove: (requestIds: string[]) => Promise<void> | void;
  onDeny: (requestId: string, reason: string) => Promise<void> | void;
  onBuyInstead: (line: HubRunRequestLine) => Promise<void> | void;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [denying, setDenying] = useState<HubRunRequestLine | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function run(key: string, fn: () => Promise<void> | void) {
    if (busy) return;
    setBusy(key);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="req-ledger">
      {groups.map((group) => {
        const isCollapsed = collapsed[group.key] ?? false;
        return (
          <section key={group.key} className="req-group">
            <div className="req-group-head">
              <button
                type="button"
                className="req-group-toggle"
                aria-expanded={!isCollapsed}
                onClick={() => setCollapsed((c) => ({ ...c, [group.key]: !isCollapsed }))}
              >
                <span className={`req-caret ${isCollapsed ? '' : 'is-open'}`} aria-hidden />
                <h2 className="req-group-name">{group.label}</h2>
              </button>
              <span className="pm-pill is-violet">{group.waiting}</span>
              <span className="req-group-age">
                oldest {relativeAge(group.oldestRequestedAt)} ago
              </span>
              {/* Approve-all earns its place only when it beats the row's own
                  button. On a single ask it's the same click wearing a hat. */}
              {group.approvableCount > 1 && (
                <button
                  type="button"
                  className="pm-btn is-ghost req-approve-all"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(`all-${group.key}`, () =>
                      onApprove(group.lines.filter((l) => l.approvable).map((l) => l.requestId)),
                    )
                  }
                >
                  {busy === `all-${group.key}`
                    ? 'Approving…'
                    : `Approve all ${group.approvableCount}`}
                </button>
              )}
            </div>

            {!isCollapsed && (
              <div className="req-group-body">
                {group.lines.map((line) => (
                  <RequestRow
                    key={line.requestId}
                    line={line}
                    busy={busy}
                    onApprove={() => void run(line.requestId, () => onApprove([line.requestId]))}
                    onDeny={() => setDenying(line)}
                    onBuyInstead={() => void run(line.requestId, () => onBuyInstead(line))}
                  />
                ))}
              </div>
            )}
          </section>
        );
      })}

      {denying && (
        <DenyReasonDialog
          line={denying}
          onCancel={() => setDenying(null)}
          onConfirm={async (reason) => {
            await onDeny(denying.requestId, reason);
            setDenying(null);
          }}
        />
      )}
    </div>
  );
}

function RequestRow({
  line,
  busy,
  onApprove,
  onDeny,
  onBuyInstead,
}: {
  line: HubRunRequestLine;
  busy: string | null;
  onApprove: () => void;
  onDeny: () => void;
  onBuyInstead: () => void;
}) {
  const working = busy === line.requestId;
  return (
    <div className={`req-row ${line.approvable ? '' : 'is-short'}`}>
      <span className="req-avatar" aria-hidden>
        {initials(line.requestedBy)}
      </span>

      <div className="req-main">
        <div className="req-item">
          {line.productName}
          <span className="req-qty"> — {line.requestedQuantity}</span>
          {/* A freeform ask (PM-366): flag it plainly so the approver knows it's a new
              item to decide on, not a shelf they can move from. Neutral, not urgent —
              is-violet is reserved for internal moves. */}
          {line.isFreeform && (
            <span className="pm-pill" style={{ marginLeft: 8 }}>
              New item
            </span>
          )}
        </div>
        <div className="req-meta">
          <span className="req-who">
            {line.requestedBy} · {relativeAge(line.requestedAt)} ago · {line.toRoomName}
          </span>
          <StockPill line={line} />
        </div>
      </div>

      <div className="req-actions">
        {line.approvable ? (
          <button
            type="button"
            className="pm-btn is-primary"
            disabled={busy !== null}
            onClick={onApprove}
          >
            {working ? 'Approving…' : 'Approve'}
          </button>
        ) : (
          /* No dead ends: the move is impossible, so the only correct action left
             is the purchase — and the app takes it rather than making Dana
             remember to (PM-349). */
          <button
            type="button"
            className="pm-btn req-buy"
            disabled={busy !== null}
            onClick={onBuyInstead}
          >
            {working ? 'Adding…' : 'Buy instead'}
          </button>
        )}
        <button type="button" className="pm-btn is-ghost" disabled={busy !== null} onClick={onDeny}>
          Deny
        </button>
      </div>
    </div>
  );
}

/**
 * What you can do about this ask, as one glanceable fact.
 *
 * Framed as your own stock, not the hub's — anyone can be asked, not just the hub,
 * and whoever's reading this inbox is the one being asked. Cover it or buy it: a
 * part-filled ask leaves the rest as nobody's problem, so "you have 5 of 12" reads
 * as a problem, not a partial win.
 */
function StockPill({ line }: { line: HubRunRequestLine }) {
  if (line.hubAvailable === 0) {
    return <span className="pm-pill is-err">You&apos;re out</span>;
  }
  if (!line.approvable) {
    return (
      <span className="pm-pill is-warn">
        You have {line.hubAvailable} of {line.requestedQuantity}
      </span>
    );
  }
  return <span className="pm-pill is-aqua">You have {line.hubAvailable}</span>;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  const first = parts[0]?.[0] ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return (first + last).toUpperCase();
}
