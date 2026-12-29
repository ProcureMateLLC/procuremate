'use client';

/**
 * PM-432 review flow: show the operator what the par engine picked and let
 * them adjust — never silently pretend they set it.
 *
 *   1. If the org never gave a daily volume, ask for that ONE number
 *      (the facility type's own wording) instead of asking for 55 targets.
 *   2. Dry-run the seeder and render the plan — product · room · on hand ·
 *      proposed target — with every proposed number editable inline.
 *   3. Apply. Untouched lines go through POST /api/par/seed-recommended
 *      (recorded as 'recommended'); EDITED lines are operator choices and go
 *      through the bulk set_reorder_points PATCH, which records them as
 *      operator-chosen. Closing before Apply writes nothing (step 1's volume
 *      save is its own explicit submit).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toast';
import type { ParSeedReviewLine, ParSeedSummary } from '@/lib/par/seed-pars-load';

type Phase = 'loading' | 'volume' | 'review' | 'applying' | 'error';

interface Envelope<T> {
  ok?: boolean;
  data?: T;
  error?: { message?: string };
}

async function postJson<T>(url: string, method: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const parsed = (await res.json().catch(() => null)) as Envelope<T> | null;
  if (!res.ok || !parsed?.ok || parsed.data === undefined) {
    throw new Error(parsed?.error?.message ?? 'Something went wrong — please try again.');
  }
  return parsed.data;
}

/** "12 items get a target, 3 stay as you set them, 2 we don't recognize." */
function summaryLine(s: ParSeedSummary): string {
  const parts = [`${s.planned} ${s.planned === 1 ? 'item gets' : 'items get'} a suggested target`];
  if (s.skippedOperatorRows > 0) {
    parts.push(
      `${s.skippedOperatorRows} ${s.skippedOperatorRows === 1 ? 'stays' : 'stay'} as you set ${
        s.skippedOperatorRows === 1 ? 'it' : 'them'
      }`,
    );
  }
  if (s.unmatchedItems > 0) {
    parts.push(
      `${s.unmatchedItems} we don't recognize ${s.unmatchedItems === 1 ? 'is' : 'are'} left alone`,
    );
  }
  return `${parts.join(', ')}.`;
}

export function SetTargetLevelsButton({ label = 'Set target levels' }: { label?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="pm-btn is-sm is-primary" onClick={() => setOpen(true)}>
        {label}
      </button>
      {open ? <SetTargetLevelsDialog onClose={() => setOpen(false)} /> : null}
    </>
  );
}

export function SetTargetLevelsDialog({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const [phase, setPhase] = useState<Phase>('loading');
  const [summary, setSummary] = useState<ParSeedSummary | null>(null);
  const [volume, setVolume] = useState('');
  const [volumeBusy, setVolumeBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  // Raw input text per item row; only values that parse AND differ from the
  // proposal count as operator edits.
  const [edits, setEdits] = useState<Record<string, string>>({});
  // Blocks a double-submit already in flight (state lands a render later).
  const submitting = useRef(false);

  const loadPlan = useCallback(async () => {
    setPhase('loading');
    setErrorMsg(null);
    try {
      const data = await postJson<ParSeedSummary>('/api/par/seed-recommended', 'POST', {
        dryRun: true,
      });
      setSummary(data);
      setEdits({});
      setPhase(data.needsVolume ? 'volume' : 'review');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Something went wrong.');
      setPhase('error');
    }
  }, []);

  useEffect(() => {
    // Deferred one microtask: the effect body itself must not schedule state
    // updates synchronously (react-hooks/set-state-in-effect), and the loader
    // sets loading/error state on its own schedule once it runs.
    queueMicrotask(() => void loadPlan());
  }, [loadPlan]);

  const groups = useMemo(() => {
    const byProduct = new Map<string, ParSeedReviewLine[]>();
    for (const line of summary?.lines ?? []) {
      const list = byProduct.get(line.productName);
      if (list) list.push(line);
      else byProduct.set(line.productName, [line]);
    }
    return [...byProduct.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [summary]);

  /** The operator's changed numbers: parseable, non-negative, ≠ the proposal. */
  const editedPairs = useMemo(() => {
    const pairs: { id: string; reorder_point: number }[] = [];
    for (const line of summary?.lines ?? []) {
      const raw = edits[line.itemRowId];
      if (raw === undefined || raw.trim() === '') continue;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n === line.proposedReorderPoint) continue;
      pairs.push({ id: line.itemRowId, reorder_point: n });
    }
    return pairs;
  }, [summary, edits]);

  const submitVolume = async () => {
    const n = Number(volume);
    if (!Number.isFinite(n) || n <= 0 || volumeBusy) return;
    setVolumeBusy(true);
    setErrorMsg(null);
    try {
      await postJson('/api/par/volume', 'POST', { dailyVolume: n });
      await loadPlan();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Something went wrong.');
    } finally {
      setVolumeBusy(false);
    }
  };

  const apply = async () => {
    if (!summary || submitting.current) return;
    submitting.current = true;
    setPhase('applying');
    setErrorMsg(null);
    try {
      // Recommended pass first, operator edits second: the seeder writes every
      // planned row as 'recommended', then the bulk PATCH overwrites the edited
      // rows with the operator's numbers (recorded as operator-chosen). This
      // order also keeps an operator's explicit 0 from being re-seeded.
      const seeded = await postJson<{ applied: number }>('/api/par/seed-recommended', 'POST', {});
      if (editedPairs.length > 0) {
        await postJson('/api/inventory/bulk', 'PATCH', {
          action: 'set_reorder_points',
          pairs: editedPairs,
        });
      }
      const count = seeded.applied;
      toast.success(`Target levels set for ${count} ${count === 1 ? 'item' : 'items'}`);
      router.refresh();
      onClose();
    } catch (err) {
      submitting.current = false;
      setPhase('review');
      setErrorMsg(err instanceof Error ? err.message : 'Something went wrong.');
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && phase !== 'applying' && onClose()}>
      <DialogContent className="max-w-[620px]">
        <DialogHeader>
          <DialogTitle>Set target levels</DialogTitle>
        </DialogHeader>

        {phase === 'loading' ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--pm-ink-2)' }}>
            <Spinner /> Checking your inventory…
          </div>
        ) : null}

        {phase === 'error' ? (
          <div style={{ display: 'grid', gap: 12 }}>
            <p style={{ margin: 0, color: 'var(--pm-err)' }}>{errorMsg}</p>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="pm-btn is-sm" onClick={() => void loadPlan()}>
                Try again
              </button>
              <button type="button" className="pm-btn is-sm is-ghost" onClick={onClose}>
                Close
              </button>
            </div>
          </div>
        ) : null}

        {phase === 'volume' && summary ? (
          <div style={{ display: 'grid', gap: 12 }}>
            <p style={{ margin: 0, color: 'var(--pm-ink-2)', fontSize: 13.5 }}>
              One number is all we need — we&rsquo;ll use it to suggest a target level for each item
              you stock.
            </p>
            <label style={{ display: 'grid', gap: 6, fontWeight: 600 }}>
              {summary.activityPrompt}
              <Input
                type="number"
                min={1}
                inputMode="numeric"
                value={volume}
                autoFocus
                disabled={volumeBusy}
                onChange={(e) => setVolume(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void submitVolume();
                }}
              />
            </label>
            {errorMsg ? <p style={{ margin: 0, color: 'var(--pm-err)' }}>{errorMsg}</p> : null}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="pm-btn is-sm is-ghost"
                disabled={volumeBusy}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="button"
                className="pm-btn is-sm is-primary"
                disabled={volumeBusy || !(Number(volume) > 0)}
                onClick={() => void submitVolume()}
              >
                {volumeBusy ? 'Saving…' : 'Continue'}
              </button>
            </div>
          </div>
        ) : null}

        {(phase === 'review' || phase === 'applying') && summary ? (
          summary.planned === 0 ? (
            <div style={{ display: 'grid', gap: 12 }}>
              <p style={{ margin: 0, color: 'var(--pm-ink-2)' }}>
                Nothing to set — every item we recognize already has a target level.
                {summary.unmatchedItems > 0
                  ? ` ${summary.unmatchedItems} ${
                      summary.unmatchedItems === 1 ? 'item' : 'items'
                    } we don't recognize ${summary.unmatchedItems === 1 ? 'is' : 'are'} left alone.`
                  : ''}
              </p>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button type="button" className="pm-btn is-sm" onClick={onClose}>
                  Close
                </button>
              </div>
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 12 }}>
              <p style={{ margin: 0, color: 'var(--pm-ink-2)', fontSize: 13.5 }}>
                Here&rsquo;s what we picked, based on your daily volume. Change any number you like
                — your numbers win.
              </p>
              <p style={{ margin: 0, fontSize: 13, color: 'var(--pm-ink-3)' }}>
                {summaryLine(summary)}
              </p>

              <div
                style={{
                  maxHeight: '46dvh',
                  overflowY: 'auto',
                  border: '1px solid var(--pm-line-soft)',
                  borderRadius: 10,
                }}
              >
                {groups.map(([productName, lines]) => (
                  <div key={productName}>
                    <div
                      style={{
                        padding: '8px 12px 4px',
                        fontWeight: 700,
                        fontSize: 13.5,
                        color: 'var(--pm-ink)',
                      }}
                    >
                      {productName}
                    </div>
                    {lines.map((line) => {
                      const raw = edits[line.itemRowId];
                      const parsed = raw === undefined || raw.trim() === '' ? null : Number(raw);
                      const edited =
                        parsed != null &&
                        Number.isInteger(parsed) &&
                        parsed >= 0 &&
                        parsed !== line.proposedReorderPoint;
                      return (
                        <div
                          key={line.itemRowId}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 12,
                            padding: '6px 12px',
                            borderTop: '1px solid var(--pm-line-soft)',
                          }}
                        >
                          <div style={{ flex: 1, fontSize: 13, color: 'var(--pm-ink-2)' }}>
                            {line.roomName ?? 'Unassigned'}
                          </div>
                          <div style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>
                            {line.currentQuantity} on hand
                          </div>
                          <div style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>
                            {line.currentReorderPoint != null && line.currentReorderPoint > 0
                              ? `target now ${line.currentReorderPoint}`
                              : 'no target yet'}
                          </div>
                          <Input
                            type="number"
                            min={0}
                            inputMode="numeric"
                            aria-label={`Target for ${line.productName} in ${
                              line.roomName ?? 'Unassigned'
                            }`}
                            className="h-8 w-20 px-2 text-right"
                            value={raw ?? String(line.proposedReorderPoint)}
                            disabled={phase === 'applying'}
                            onChange={(e) =>
                              setEdits((prev) => ({
                                ...prev,
                                [line.itemRowId]: e.target.value,
                              }))
                            }
                          />
                          {edited ? (
                            <span className="pm-pill is-aqua" style={{ fontSize: 11 }}>
                              yours
                            </span>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>

              {errorMsg ? <p style={{ margin: 0, color: 'var(--pm-err)' }}>{errorMsg}</p> : null}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button
                  type="button"
                  className="pm-btn is-sm is-ghost"
                  disabled={phase === 'applying'}
                  onClick={onClose}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="pm-btn is-sm is-primary"
                  disabled={phase === 'applying'}
                  onClick={() => void apply()}
                >
                  {phase === 'applying' ? 'Applying…' : 'Apply targets'}
                </button>
              </div>
            </div>
          )
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
