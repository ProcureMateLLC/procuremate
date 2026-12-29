'use client';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

interface Props {
  shouldAutoScan: boolean;
}

export function AutoScanTrigger({ shouldAutoScan }: Props) {
  const router = useRouter();
  // The spinner turns on WITH the decision to scan: initial value for the
  // mount case, adjusted during render if the server flips the flag later —
  // never set synchronously from the effect (react-hooks/set-state-in-effect).
  const [scanning, setScanning] = useState(shouldAutoScan);
  const [prevAutoScan, setPrevAutoScan] = useState(shouldAutoScan);
  if (prevAutoScan !== shouldAutoScan) {
    setPrevAutoScan(shouldAutoScan);
    if (shouldAutoScan) setScanning(true);
  }

  useEffect(() => {
    if (!shouldAutoScan) return;
    let current = true;
    async function scan() {
      try {
        const response = await fetch('/api/buy/research', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
          cache: 'no-store',
        });
        // A failed scan has no new results. Refreshing it can replace the
        // user's pending filter navigation with this page's old URL.
        if (current && response.ok) router.refresh();
      } catch {
        // Optional background research must not interrupt shopping. The
        // existing manual research action exposes errors and allows retry.
      } finally {
        if (current) setScanning(false);
      }
    }
    void scan();
    return () => {
      current = false;
    };
  }, [shouldAutoScan, router]);

  if (!scanning) return null;

  return (
    <div
      style={{
        margin: '12px 0',
        padding: '10px 14px',
        background: 'var(--pm-aqua-tint)',
        border: '1px solid var(--pm-line)',
        borderRadius: 8,
        fontSize: 12,
        color: 'var(--pm-ink-2)',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
      }}
    >
      <span style={{ display: 'inline-block', animation: 'spin 1s linear infinite' }}>⟳</span>
      <span>Scanning your inventory for savings opportunities… this takes ~30 seconds.</span>
    </div>
  );
}
