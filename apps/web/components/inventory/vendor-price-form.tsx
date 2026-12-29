'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';

export function RemovePriceButton({ itemId, priceId }: { itemId: string; priceId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  const remove = async () => {
    setBusy(true);
    await fetch(`/api/inventory/${itemId}/price?priceId=${priceId}`, { method: 'DELETE' });
    router.refresh();
    setBusy(false);
  };

  return (
    <button
      type="button"
      onClick={() => void remove()}
      disabled={busy}
      title="Remove price"
      style={{
        background: 'none',
        border: 'none',
        cursor: busy ? 'default' : 'pointer',
        color: 'var(--pm-ink-3)',
        fontSize: 16,
        lineHeight: 1,
        padding: '0 4px',
        opacity: busy ? 0.4 : 1,
      }}
    >
      ×
    </button>
  );
}
