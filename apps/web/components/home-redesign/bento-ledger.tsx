'use client';

import { useEffect, useRef } from 'react';

import { el } from './dom';

interface Row {
  name: string;
  delta: string;
  v: string;
  cls: 'up' | 'dn';
}

const seed: Row[] = [
  { name: 'Toothbrushes', delta: '−2 · proposed', v: '36', cls: 'dn' },
  { name: 'Canned soup', delta: '+12 · proposed', v: '96', cls: 'up' },
  { name: 'Bandages', delta: '−1 · proposed', v: '24', cls: 'dn' },
  { name: 'Shampoo', delta: '+4 · proposed', v: '22', cls: 'up' },
];

const samples: Row[] = [
  { name: 'Hand soap', delta: '+8 · proposed', v: '32', cls: 'up' },
  { name: 'Gloves', delta: '−4 · proposed', v: '54', cls: 'dn' },
  { name: 'Towels', delta: '+2 · proposed', v: '18', cls: 'up' },
  { name: 'Granola bars', delta: '+24 · proposed', v: '120', cls: 'up' },
  { name: 'Diapers', delta: '−6 · proposed', v: '38', cls: 'dn' },
  { name: 'Antiseptic', delta: '+3 · proposed', v: '15', cls: 'up' },
];

export function BentoLedger() {
  const ledgerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const ledger = ledgerRef.current;
    if (!ledger) return;
    let i = 0;
    const id = setInterval(() => {
      const s = samples[i % samples.length]!;
      i++;
      const rows = ledger.querySelectorAll('.b-ledger-row');
      if (rows.length === 0) return;
      rows[rows.length - 1]!.remove();
      const row = el(
        'div',
        'b-ledger-row fade',
        el('span', 'name', s.name),
        el('span', 'delta', s.delta),
        el('span', `v ${s.cls}`, s.v),
      );
      ledger.insertBefore(row, ledger.firstChild);
    }, 3500);
    return () => clearInterval(id);
  }, []);

  return (
    <div className="b-card span-3 reveal dark">
      <div className="b-eye mono">— 02 / Reviews</div>
      <h3>Changes wait for your review.</h3>
      <p style={{ marginBottom: 8 }}>
        Confirmed shelf changes become proposed count updates. Approve the evidence before inventory
        changes; auto-apply stays off unless an administrator enables it.
      </p>
      <div className="b-ledger" id="ledger" ref={ledgerRef}>
        {seed.map((r) => (
          <div key={r.name} className="b-ledger-row">
            <span className="name">{r.name}</span>
            <span className="delta">{r.delta}</span>
            <span className={`v ${r.cls}`}>{r.v}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
