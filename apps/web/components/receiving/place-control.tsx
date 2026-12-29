'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import type { PlaceRoomOption } from '@/lib/receiving/deliveries-load';

export function PlaceControl({
  itemId,
  quantity,
  rooms,
}: {
  itemId: string;
  quantity: number;
  rooms: PlaceRoomOption[];
}) {
  const router = useRouter();
  const toast = useToast();
  const [roomId, setRoomId] = useState('');
  const [busy, setBusy] = useState(false);

  async function place() {
    if (!roomId || busy) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/inventory/${itemId}/transfer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity, to_location_id: roomId }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.ok)
        throw new Error(json?.error?.message ?? 'Could not place the item.');
      toast.success('Placed', 'Moved out of Receiving — see Timeline.');
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not place the item.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: 'flex', gap: 8, flex: '0 0 auto', alignItems: 'center' }}>
      <select
        value={roomId}
        onChange={(e) => setRoomId(e.target.value)}
        disabled={busy}
        aria-label="Choose a room"
        style={{
          padding: '8px 10px',
          borderRadius: 10,
          border: '1px solid var(--pm-line)',
          background: 'var(--pm-elev)',
          color: 'var(--pm-ink)',
          fontFamily: 'inherit',
          fontSize: 14,
        }}
      >
        <option value="">Place in…</option>
        {rooms.map((r) => (
          <option key={r.id} value={r.id}>
            {r.buildingName} · {r.name}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="pm-btn is-aqua"
        disabled={busy || !roomId}
        onClick={() => void place()}
      >
        Place
      </button>
    </div>
  );
}
