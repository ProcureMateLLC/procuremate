'use client';

import { useEffect, useRef } from 'react';

import { el } from './dom';

interface Item {
  name: string;
  old: number;
  neu: number;
  oldVendor: string;
  newVendor: string;
  monthly: number;
}

const items: Item[] = [
  {
    name: 'Hand soap, 16oz pump',
    old: 4.2,
    neu: 2.85,
    oldVendor: 'Staples',
    newVendor: 'Webstaurant',
    monthly: 162,
  },
  {
    name: 'Nitrile gloves, 100 ct',
    old: 14.99,
    neu: 11.4,
    oldVendor: 'Amazon',
    newVendor: 'Uline',
    monthly: 287,
  },
  {
    name: 'Campbell’s tomato soup, case of 24',
    old: 32.0,
    neu: 26.5,
    oldVendor: 'Sysco',
    newVendor: 'Costco Biz',
    monthly: 165,
  },
  {
    name: 'Paper towels, 12-roll bulk',
    old: 24.5,
    neu: 19.2,
    oldVendor: 'Costco',
    newVendor: 'Sam’s Club',
    monthly: 106,
  },
];

export function BentoArgus() {
  const cardRef = useRef<HTMLDivElement>(null);
  const statusRef = useRef<HTMLSpanElement>(null);
  const totalRef = useRef<HTMLSpanElement>(null);
  const findingsRef = useRef<HTMLSpanElement>(null);
  const nowItemRef = useRef<HTMLDivElement>(null);
  const nowBarRef = useRef<HTMLSpanElement>(null);
  const dealsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const card = cardRef.current;
    if (!card) return;

    let started = false;
    let cancelled = false;
    let totalSavings = 0;
    let foundCount = 0;

    const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

    function tweenTotal(to: number) {
      const el = totalRef.current;
      if (!el) return;
      const from = totalSavings;
      totalSavings = to;
      const start = performance.now();
      const dur = 700;
      function tick(t: number) {
        if (cancelled || !totalRef.current) return;
        const p = Math.min(1, (t - start) / dur);
        const eased = 1 - Math.pow(1 - p, 3);
        const v = from + (to - from) * eased;
        totalRef.current.textContent = '$' + Math.round(v).toLocaleString();
        if (p < 1) requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    }

    function addDeal(item: Item, pct: number) {
      const dealsEl = dealsRef.current;
      if (!dealsEl) return;
      const deal = el(
        'div',
        'argus-deal',
        el(
          'div',
          '',
          el('div', 'argus-deal-name', item.name),
          el('div', 'argus-deal-vendor', `${item.oldVendor} → `, el('b', '', item.newVendor)),
        ),
        el(
          'div',
          'argus-deal-prices',
          el('span', 'argus-deal-old', `$${item.old.toFixed(2)}`),
          el('span', 'argus-deal-new', `$${item.neu.toFixed(2)}`),
        ),
        el('div', 'argus-deal-save', `−${pct}%`),
      );
      dealsEl.insertBefore(deal, dealsEl.firstChild);
      while (dealsEl.children.length > 3) {
        dealsEl.removeChild(dealsEl.lastChild!);
      }
    }

    async function processItem(item: Item) {
      const nowItem = nowItemRef.current;
      const nowBar = nowBarRef.current;
      const findingsEl = findingsRef.current;
      if (!nowItem || !nowBar || !findingsEl) return;
      nowItem.style.opacity = '0';
      await wait(180);
      if (cancelled) return;
      nowItem.textContent = item.name;
      nowItem.style.opacity = '1';
      nowBar.style.transition = 'none';
      nowBar.style.width = '0%';
      void nowBar.offsetWidth;
      nowBar.style.transition = 'width 1.4s ease-out';
      nowBar.style.width = '100%';
      await wait(1500);
      if (cancelled) return;
      const pct = Math.round((1 - item.neu / item.old) * 100);
      addDeal(item, pct);
      foundCount++;
      findingsEl.textContent = String(Math.min(46, 3 + foundCount * 7));
      tweenTotal(totalSavings + item.monthly);
      await wait(700);
    }

    async function run() {
      await wait(600);
      let loop = 0;
      while (!cancelled) {
        for (const item of items) {
          if (cancelled) return;
          await processItem(item);
        }
        loop++;
        await wait(1200);
        if (loop >= 1 && statusRef.current) {
          statusRef.current.textContent = 'Deals ready to review';
          await wait(2400);
          if (cancelled) return;
          statusRef.current.textContent = 'Hunting deals';
        }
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
    <div ref={cardRef} className="b-card span-3 reveal">
      <div className="b-eye mono">— 04 / Finds cheaper vendors</div>
      <h3>
        <span className="serif">Cheaper</span> prices, found before you reorder.
      </h3>
      <p>
        It continuously scans your vendors and surfaces lower prices, better alternatives, and bulk
        deals before you reorder.
      </p>
      <div className="b-argus" id="argusDemo">
        <div className="argus-head">
          <div className="argus-status">
            <span className="argus-orb" />
            <span ref={statusRef} className="argus-status-text">
              Hunting deals
            </span>
          </div>
          <div className="argus-progress mono">
            <span ref={findingsRef}>0</span> / 47 items
          </div>
        </div>
        <div className="argus-now">
          <div className="argus-now-label">Currently checking</div>
          <div ref={nowItemRef} className="argus-now-item">
            Hand soap, 16oz
          </div>
          <div className="argus-now-bar">
            <span ref={nowBarRef} />
          </div>
        </div>
        <div ref={dealsRef} className="argus-deals" />
        <div className="argus-foot">
          <span className="argus-foot-label">Example savings this scan</span>
          <span ref={totalRef} className="argus-total">
            $0
          </span>
        </div>
      </div>
      <p style={{ fontSize: 11, marginTop: 8, opacity: 0.6 }}>
        Illustrative example. Actual savings depend on your vendors and usage.
      </p>
    </div>
  );
}
