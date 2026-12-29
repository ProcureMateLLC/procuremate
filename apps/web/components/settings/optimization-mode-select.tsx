'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';

type Mode = 'smart' | 'cheapest' | 'consolidated';

const OPTIONS: { value: Mode; label: string; description: string }[] = [
  {
    value: 'smart',
    label: 'Smart',
    description: 'balances savings, lead time, and existing relationships',
  },
  { value: 'cheapest', label: 'Cheapest', description: 'strictly lowest landed cost' },
  { value: 'consolidated', label: 'Consolidated', description: 'fewer vendors, fewer deliveries' },
];

export function OptimizationModeSelect({
  current,
  canManage,
}: {
  current: Mode;
  /**
   * settings.write, which staff lost in 20260728012910 — the RPC enforces it,
   * so without this the radios flip and revert with a refusal note. Read-only
   * for staff instead: the org's mode is still worth seeing.
   */
  canManage: boolean;
}) {
  const router = useRouter();
  const [selected, setSelected] = useState<Mode>(current);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const change = async (next: Mode) => {
    const prev = selected;
    setSelected(next);
    setBusy(true);
    setToast(null);
    const res = await fetch('/api/org-settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'optimization.default_mode', value: next }),
      cache: 'no-store',
    });
    setBusy(false);
    if (res.status === 403) {
      setSelected(prev);
      setToast("Your role can't change settings");
      return;
    }
    if (!res.ok) {
      setSelected(prev);
      setToast("Couldn't save — try again");
      return;
    }
    setToast('Saved');
    router.refresh();
  };

  return (
    <section id="optimization" className="pm-card" style={{ padding: 22, marginBottom: 20 }}>
      <h3 style={{ margin: '0 0 6px' }}>Optimization mode</h3>
      <p
        style={{
          fontSize: 13,
          color: 'var(--pm-ink-2)',
          marginTop: 0,
          marginBottom: 14,
        }}
      >
        How should the engine rank suggestions?
      </p>
      {!canManage && (
        <p style={{ fontSize: 12.5, color: 'var(--pm-ink-3)', marginTop: -8, marginBottom: 14 }}>
          An owner or manager changes this.
        </p>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {OPTIONS.map((opt) => (
          <label
            key={opt.value}
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 10,
              cursor: canManage ? 'pointer' : 'default',
            }}
          >
            <input
              type="radio"
              name="optimization-mode"
              value={opt.value}
              checked={selected === opt.value}
              disabled={busy || !canManage}
              onChange={() => void change(opt.value)}
              style={{ marginTop: 4 }}
            />
            <div>
              <div style={{ fontWeight: 600 }}>{opt.label}</div>
              <div style={{ fontSize: 12, color: 'var(--pm-ink-3)' }}>{opt.description}</div>
            </div>
          </label>
        ))}
      </div>
      {toast ? (
        <div role="status" style={{ marginTop: 12, fontSize: 13, color: 'var(--pm-ink-2)' }}>
          {toast}
        </div>
      ) : null}
    </section>
  );
}
