'use client';

import { useEffect, useRef } from 'react';

import { el } from './dom';

interface Finding {
  name: string;
  vendor: string;
  save: number;
  pct: number;
}

const findings: Finding[] = [
  { name: 'Canned tomato soup, case of 24', vendor: 'Costco Biz', save: 66, pct: 17 },
  { name: 'Nitrile gloves, 100ct', vendor: 'Uline', save: 29, pct: 24 },
  { name: 'Liquid hand soap, 16oz pump', vendor: 'Webstaurant', save: 32, pct: 32 },
  { name: 'Paper towels, 12-roll bulk', vendor: 'Sam’s Club', save: 32, pct: 22 },
];

export function BentoInvoice() {
  const cardRef = useRef<HTMLDivElement>(null);
  const statusRef = useRef<HTMLSpanElement>(null);
  const foundRef = useRef<HTMLSpanElement>(null);
  const totalRef = useRef<HTMLSpanElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const scanLineRef = useRef<HTMLDivElement>(null);
  const linesRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    let started = false;
    let cancelled = false;
    let total = 0;

    const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

    function tweenTotal(to: number) {
      const el = totalRef.current;
      if (!el) return;
      const from = total;
      total = to;
      const start = performance.now();
      function tick(t: number) {
        if (cancelled || !totalRef.current) return;
        const p = Math.min(1, (t - start) / 700);
        const eased = 1 - Math.pow(1 - p, 3);
        const v = from + (to - from) * eased;
        totalRef.current.textContent = '$' + Math.round(v).toLocaleString();
        if (p < 1) requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    }

    function addResult(f: Finding) {
      const resultsEl = resultsRef.current;
      if (!resultsEl) return;
      const row = el(
        'div',
        'inv-result',
        el(
          'div',
          '',
          el('div', 'inv-result-name', f.name),
          el(
            'div',
            'inv-result-meta',
            'Added to inventory · ',
            el('b', '', f.vendor),
            ` beats Sysco by ${f.pct}%`,
          ),
        ),
        el('div', 'inv-result-save', `−$${f.save}`),
      );
      resultsEl.appendChild(row);
      while (resultsEl.children.length > 4) {
        resultsEl.removeChild(resultsEl.firstChild!);
      }
    }

    async function run() {
      while (!cancelled) {
        const resultsEl = resultsRef.current;
        const totalEl = totalRef.current;
        const foundEl = foundRef.current;
        const statusEl = statusRef.current;
        const lines = linesRef.current?.querySelectorAll('.inv-line');
        const scanLine = scanLineRef.current;
        if (!resultsEl || !totalEl || !foundEl || !statusEl || !lines || !scanLine) return;

        resultsEl.replaceChildren();
        total = 0;
        totalEl.textContent = '$0';
        foundEl.textContent = '0';
        lines.forEach((l) => l.classList.remove('scanning', 'parsed'));
        statusEl.textContent = 'Reading invoice…';

        await wait(600);
        scanLine.classList.remove('active');
        void scanLine.offsetWidth;
        scanLine.classList.add('active');
        await wait(400);

        for (let i = 0; i < lines.length; i++) {
          if (cancelled) return;
          lines[i]!.classList.add('scanning');
          await wait(500);
          if (cancelled) return;
          lines[i]!.classList.remove('scanning');
          lines[i]!.classList.add('parsed');
          addResult(findings[i]!);
          foundEl.textContent = String(i + 1);
          tweenTotal(total + findings[i]!.save);
          await wait(400);
        }

        if (cancelled) return;
        statusEl.textContent = 'Inventory updated';
        await wait(2400);
        if (cancelled) return;
        statusEl.textContent = 'Hunting cheaper sources…';
        await wait(1800);
      }
    }

    const obs = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting && !started) {
            started = true;
            void run();
            obs.unobserve(card);
          }
        });
      },
      { threshold: 0.25 },
    );
    obs.observe(card);

    return () => {
      cancelled = true;
      obs.disconnect();
    };
  }, []);

  return (
    <div ref={cardRef} className="b-card span-4 reveal">
      <div className="b-eye mono">— 05 / Invoices</div>
      <h3>Drop in an invoice. Get a smarter inventory.</h3>
      <p>
        Upload a vendor invoice or snap a photo of a receipt. We auto-add the items to your
        inventory, match them to the shelf, and immediately start finding cheaper sources for every
        line item.
      </p>
      <div className="b-invoice">
        <div className="inv-doc">
          <div className="inv-doc-head">
            <div className="inv-doc-vendor">Sysco · Invoice #INV-48291</div>
            <div className="inv-doc-date mono">Mar 14, 2026</div>
          </div>
          <div className="inv-doc-lines" ref={linesRef}>
            <div className="inv-line" data-line="0">
              <span className="inv-line-name">Canned tomato soup, case of 24</span>
              <span className="inv-line-qty mono">12</span>
              <span className="inv-line-amt mono">$384.00</span>
            </div>
            <div className="inv-line" data-line="1">
              <span className="inv-line-name">Nitrile gloves, 100ct</span>
              <span className="inv-line-qty mono">8</span>
              <span className="inv-line-amt mono">$119.92</span>
            </div>
            <div className="inv-line" data-line="2">
              <span className="inv-line-name">Liquid hand soap, 16oz pump</span>
              <span className="inv-line-qty mono">24</span>
              <span className="inv-line-amt mono">$100.80</span>
            </div>
            <div className="inv-line" data-line="3">
              <span className="inv-line-name">Paper towels, 12-roll bulk</span>
              <span className="inv-line-qty mono">6</span>
              <span className="inv-line-amt mono">$147.00</span>
            </div>
          </div>
          <div className="inv-doc-total">
            <span>Total</span>
            <span className="mono">$751.72</span>
          </div>
          <div className="inv-scan-line" ref={scanLineRef} />
        </div>
        <div className="inv-out">
          <div className="inv-out-head">
            <span className="inv-out-pill">
              <span className="inv-orb" />
              <span ref={statusRef}>Reading invoice…</span>
            </span>
            <span className="inv-out-meta mono">
              <span ref={foundRef}>0</span> items added
            </span>
          </div>
          <div ref={resultsRef} className="inv-results" />
          <div className="inv-foot">
            <span className="inv-foot-label">Savings unlocked on this order</span>
            <span ref={totalRef} className="inv-foot-total">
              $0
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
