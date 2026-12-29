'use client';

import { useMemo, useState } from 'react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { pluralizeUnit } from '@/lib/inventory/units';

/*
 * Category-level usage chart (Fix Tracker item 9). Plots units *consumed* per
 * week for this item against its whole category, so the user can see how this
 * item's usage trend compares to the category it belongs to (e.g. one bottled
 * water vs. all Food/Beverage usage). Consumption = the sum of negative
 * inventory_changes deltas, bucketed weekly. Both series share one axis; the
 * item line is by definition a subset of the category line.
 */

interface UsageChange {
  inventory_item_id: string;
  quantity_delta: number;
  created_at: string;
}

type RangeId = '90d' | '6mo' | 'all';

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const TEAL = '#14B5BA';
const NAVY = '#00143F';

const RANGES: { id: RangeId; label: string; days: number | null }[] = [
  { id: '90d', label: '90 days', days: 90 },
  { id: '6mo', label: '6 mo', days: 180 },
  { id: 'all', label: 'All', days: null },
];

interface Bucket {
  t: number;
  item: number;
  category: number;
}

export function CategoryUsageChart({
  categoryName,
  itemId,
  changes,
  unit,
}: {
  categoryName: string;
  itemId: string;
  changes: UsageChange[];
  unit: string | null;
}) {
  const [range, setRange] = useState<RangeId>('90d');

  // Anchor "now" once at mount. The memo must be pure (react-hooks/purity),
  // and a per-recompute clock read also shifted the bucket window slightly
  // every time the inputs changed.
  const [now] = useState(() => Date.now());

  const { data, hasHistory } = useMemo(() => {
    const events = changes
      .map((c) => ({
        t: new Date(c.created_at).getTime(),
        qty: Math.abs(c.quantity_delta),
        isItem: c.inventory_item_id === itemId,
      }))
      .filter((c) => Number.isFinite(c.t))
      .sort((a, b) => a.t - b.t);

    const earliest = events[0]?.t ?? now;
    const rangeDef = RANGES.find((r) => r.id === range)!;
    const rawStart = rangeDef.days != null ? now - rangeDef.days * DAY_MS : earliest;
    // Align the window start to a week boundary so buckets are stable.
    const start = Math.floor(Math.max(rawStart, earliest) / WEEK_MS) * WEEK_MS;

    const buckets = new Map<number, Bucket>();
    for (let t = start; t <= now; t += WEEK_MS) {
      buckets.set(t, { t, item: 0, category: 0 });
    }
    for (const e of events) {
      if (e.t < start) continue;
      const key = Math.floor(e.t / WEEK_MS) * WEEK_MS;
      const b = buckets.get(key);
      if (!b) continue;
      b.category += e.qty;
      if (e.isItem) b.item += e.qty;
    }

    const points = Array.from(buckets.values()).sort((a, b) => a.t - b.t);
    const anyUsage = points.some((p) => p.category > 0);
    return { data: points, hasHistory: anyUsage };
  }, [changes, itemId, range, now]);

  const fmtDate = (t: number) =>
    new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

  return (
    <section className="pm-card">
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 18,
        }}
      >
        <div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>Category usage over time</div>
          <div style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>
            Weekly usage for this item vs. all {categoryName} items
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          {RANGES.map((r) => {
            const active = r.id === range;
            return (
              <button
                key={r.id}
                type="button"
                onClick={() => setRange(r.id)}
                className="pm-pill"
                aria-pressed={active}
                style={{
                  cursor: 'pointer',
                  border: 'none',
                  font: 'inherit',
                  background: active ? 'var(--pm-aqua-tint)' : 'var(--pm-line-soft)',
                  color: active ? 'var(--pm-navy)' : 'var(--pm-ink-3)',
                  fontWeight: active ? 600 : 500,
                }}
              >
                {r.label}
              </button>
            );
          })}
        </div>
      </div>

      <div style={{ position: 'relative', height: 200 }}>
        {hasHistory ? (
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
              <CartesianGrid stroke="var(--pm-line-soft)" vertical={false} />
              <XAxis
                dataKey="t"
                type="number"
                scale="time"
                domain={['dataMin', 'dataMax']}
                tickFormatter={fmtDate}
                stroke="rgba(0,20,63,.4)"
                fontSize={11}
                minTickGap={36}
              />
              <YAxis stroke="rgba(0,20,63,.4)" fontSize={11} allowDecimals={false} width={42} />
              <Tooltip
                contentStyle={{
                  background: '#fff',
                  border: '1px solid var(--pm-line-soft)',
                  borderRadius: 10,
                  fontSize: 12,
                  color: NAVY,
                  boxShadow: 'var(--pm-shadow-lg)',
                }}
                labelFormatter={(t) =>
                  `Week of ${new Date(Number(t)).toLocaleDateString(undefined, {
                    month: 'short',
                    day: 'numeric',
                  })}`
                }
                formatter={(value, name) => {
                  const qty = Number(value);
                  return [`${qty} ${pluralizeUnit(unit, qty)} used`, name];
                }}
              />
              <Line
                type="monotone"
                dataKey="category"
                name={`${categoryName} total`}
                stroke={NAVY}
                strokeWidth={2}
                strokeOpacity={0.45}
                dot={false}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="item"
                name="This item"
                stroke={TEAL}
                strokeWidth={2}
                dot={false}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        ) : (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 4,
              textAlign: 'center',
              padding: '0 16px',
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--pm-ink-2)' }}>
              No category usage yet
            </div>
            <div style={{ fontSize: 12, color: 'var(--pm-ink-3)' }}>
              Usage trends appear once items in {categoryName} start moving.
            </div>
          </div>
        )}
      </div>

      <div
        style={{ display: 'flex', gap: 18, fontSize: 12, color: 'var(--pm-ink-3)', marginTop: 12 }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 10, height: 2, background: TEAL }} /> This item
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 10, height: 2, background: NAVY, opacity: 0.45 }} /> {categoryName}{' '}
          total
        </div>
      </div>
    </section>
  );
}
