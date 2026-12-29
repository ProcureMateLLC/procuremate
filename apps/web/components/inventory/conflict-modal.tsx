'use client';
import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

interface ConflictRow {
  id: string;
  value_a: { source?: string; count?: number };
  value_b: { source?: string; count?: number };
}

export function ConflictModal({ itemId }: { itemId: string }) {
  const router = useRouter();
  const search = useSearchParams();
  const [conflict, setConflict] = useState<ConflictRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [chosen, setChosen] = useState<'a' | 'b' | 'custom'>('a');
  const [customCount, setCustomCount] = useState<string>('0');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resolved404, setResolved404] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const res = await fetch(`/api/inventory/conflicts/${itemId}`, { cache: 'no-store' });
      if (cancelled) return;
      if (res.status === 404) {
        setResolved404(true);
        setLoading(false);
        return;
      }
      if (!res.ok) {
        setError('Could not load conflict');
        setLoading(false);
        return;
      }
      const body = (await res.json()) as { data: ConflictRow };
      setConflict(body.data);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [itemId]);

  const close = () => {
    const next = new URLSearchParams(search.toString());
    next.delete('conflict');
    router.replace(`?${next.toString()}`, { scroll: false });
  };

  if (resolved404) {
    return (
      <Backdrop onClose={close}>
        <Card>
          <h3 style={{ margin: '0 0 12px' }}>Conflict already resolved</h3>
          <p style={{ color: 'var(--pm-ink-3)', fontSize: 13 }}>
            Someone else may have resolved this. Refreshing...
          </p>
          <button
            type="button"
            className="pm-btn"
            onClick={() => {
              close();
              router.refresh();
            }}
          >
            Close
          </button>
        </Card>
      </Backdrop>
    );
  }

  if (loading || !conflict) {
    return (
      <Backdrop onClose={close}>
        <Card>
          <div style={{ padding: 20, fontSize: 13 }}>Loading conflict...</div>
        </Card>
      </Backdrop>
    );
  }

  const labelA = `${conflict.value_a.source ?? 'A'} said ${conflict.value_a.count ?? '?'}`;
  const labelB = `${conflict.value_b.source ?? 'B'} saw ${conflict.value_b.count ?? '?'}`;

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    const body =
      chosen === 'custom' ? { chosen: 'custom', count: Number(customCount) } : { chosen };
    const res = await fetch(`/api/inventory/conflicts/${itemId}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    if (res.status === 404) {
      setResolved404(true);
      setSubmitting(false);
      return;
    }
    if (!res.ok) {
      setError('Could not resolve — try again');
      setSubmitting(false);
      return;
    }
    setSubmitting(false);
    close();
    router.refresh();
  };

  return (
    <Backdrop onClose={close}>
      <Card>
        <h3 style={{ margin: '0 0 8px' }}>Resolve conflict</h3>
        <p style={{ color: 'var(--pm-ink-3)', fontSize: 13, margin: '0 0 16px' }}>
          Two sources don&apos;t agree.
        </p>

        <label style={rowStyle}>
          <input
            type="radio"
            name="chosen"
            checked={chosen === 'a'}
            onChange={() => setChosen('a')}
          />
          {labelA}
        </label>
        <label style={rowStyle}>
          <input
            type="radio"
            name="chosen"
            checked={chosen === 'b'}
            onChange={() => setChosen('b')}
          />
          {labelB}
        </label>
        <label style={rowStyle}>
          <input
            type="radio"
            name="chosen"
            checked={chosen === 'custom'}
            onChange={() => setChosen('custom')}
          />
          Custom:
          <input
            type="number"
            min={0}
            value={customCount}
            onChange={(e) => setCustomCount(e.target.value)}
            onFocus={() => setChosen('custom')}
            style={{ width: 80, marginLeft: 8 }}
          />
        </label>

        {error ? (
          <div style={{ color: 'var(--pm-err)', fontSize: 13, marginTop: 8 }}>{error}</div>
        ) : null}

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 18 }}>
          <button type="button" className="pm-btn" onClick={close} disabled={submitting}>
            Cancel
          </button>
          <button
            type="button"
            className="pm-btn is-primary"
            onClick={() => void submit()}
            disabled={submitting}
          >
            {submitting ? 'Resolving...' : 'Resolve & unfreeze'}
          </button>
        </div>
      </Card>
    </Backdrop>
  );
}

const rowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  padding: '8px 0',
  fontSize: 14,
};

function Backdrop({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,.42)',
        zIndex: 60,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <div onClick={(e) => e.stopPropagation()} style={{ width: '100%', maxWidth: 440 }}>
        {children}
      </div>
    </div>
  );
}

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div className="pm-card" style={{ padding: 22, background: 'var(--pm-card-bg, #fff)' }}>
      {children}
    </div>
  );
}
