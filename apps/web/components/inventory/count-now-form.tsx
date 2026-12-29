'use client';

import { useId, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { isOneToOneUnit } from '@/lib/inventory/camera-unit-key';
import { pluralizeUnit } from '@/lib/inventory/units';

const INT4_MAX = 2_147_483_647;

/**
 * Count now (PM-621): answers a "Count may be off" flag in one step. The person
 * types how many are in the room now. With a waiting camera reading behind the
 * flag, `POST /api/inference-results/[id]/count` (#1054) writes that count
 * through `commit_scan_count` and closes the reading without its change, so the
 * person's number is the only thing written. Without one (a camera drift write,
 * 20261023193000), `POST /api/inventory/[id]/count` counts the item through the
 * same seam; a count that confirms the record clears the flag too. The routes
 * check who may count, in plain words shown here.
 */
export function CountNowForm({
  resultId,
  itemId,
  unit,
}: {
  /** The waiting reading the count closes, or null to count the item alone. */
  resultId: string | null;
  itemId: string;
  /** The item's counting unit as stored, for the field's label; may be blank. */
  unit: string | null;
}) {
  const router = useRouter();
  const toast = useToast();
  const fieldId = useId();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingCount = useRef<{ itemId: string; quantity: number; requestId: string } | null>(null);
  const counted = Number(value);
  const valid =
    value.trim() !== '' && Number.isSafeInteger(counted) && counted >= 0 && counted <= INT4_MAX;

  async function submit() {
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    // A lost response may already have committed. Retrying the same number must
    // replay that count, not overwrite camera movements that arrived since it.
    if (
      !resultId &&
      (pendingCount.current?.itemId !== itemId || pendingCount.current.quantity !== counted)
    ) {
      pendingCount.current = { itemId, quantity: counted, requestId: crypto.randomUUID() };
    }
    try {
      const res = resultId
        ? await fetch(`/api/inference-results/${encodeURIComponent(resultId)}/count`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ inventory_item_id: itemId, counted_quantity: counted }),
          })
        : await fetch(`/api/inventory/${encodeURIComponent(itemId)}/count`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              counted_quantity: counted,
              request_id: pendingCount.current?.requestId,
            }),
          });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { quantity_on_hand?: number };
        error?: { message?: string };
      } | null;
      if (!res.ok || !body?.ok) {
        setError(body?.error?.message ?? 'Could not save the count. Try again.');
        return;
      }
      toast.success(`Counted ${body.data?.quantity_on_hand ?? counted}`);
      pendingCount.current = null;
      setValue('');
      router.refresh();
    } catch {
      setError('Could not reach ProcureMate. Check the connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  // A package word reads as a noun ("How many bottles…"); a blank or
  // one-at-a-time unit (each, ea, units, pcs) has none to say.
  const noun = unit?.trim() && !isOneToOneUnit(unit) ? pluralizeUnit(unit, 2) : null;
  return (
    <form
      className="inv-status-pills"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label htmlFor={fieldId} style={{ fontSize: 13, color: 'var(--pm-ink-2)' }}>
        {noun ? `How many ${noun} are here now?` : 'How many are here now?'}
      </label>
      <Input
        id={fieldId}
        type="number"
        inputMode="numeric"
        min={0}
        step={1}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        style={{ width: 96 }}
        aria-invalid={value.trim() !== '' && !valid}
      />
      <Button type="submit" size="sm" disabled={!valid || busy}>
        {busy ? 'Saving…' : 'Count now'}
      </Button>
      {error ? (
        <span role="alert" style={{ fontSize: 13, color: 'var(--pm-err)' }}>
          {error}
        </span>
      ) : null}
    </form>
  );
}
