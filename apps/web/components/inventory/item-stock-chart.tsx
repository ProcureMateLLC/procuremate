'use client';

import { useMemo, useState } from 'react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceDot,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { pluralizeUnit } from '@/lib/inventory/units';

/*
 * Per-item stock-level chart. Reconstructs the running on-hand quantity over
 * time from the `inventory_changes` delta log, anchored at the item's current
 * on-hand count. Walking the log forward from an inferred starting balance
 * (current on-hand minus the sum of all deltas) gives the true stock level at
 * every point — including the initial ramp — so even a couple of adjustments
 * plot as a real step series rather than the flat line the old SVG drew.
 *
 * Uses recharts (already a web-app dependency, see item-velocity-chart.tsx).
 */

interface Change {
  quantity_delta: number;
  created_at: string | null;
  source?: string | null;
}

type RangeId = '90d' | '6mo' | 'all';

const DAY_MS = 86_400_000;
const TEAL = '#14B5BA';
const NAVY = '#00143F';

const RANGES: { id: RangeId; label: string; days: number | null }[] = [
  { id: '90d', label: '90 days', days: 90 },
  { id: '6mo', label: '6 mo', days: 180 },
  { id: 'all', label: 'All', days: null },
];

const REORDER_SOURCES = new Set(['purchased', 'vendor_delivery']);

interface Point {
  t: number;
  stock: number;
}

export function ItemStockChart({
  changes,
  onHand,
  reorderPoint,
  unit,
  itemCreatedAt,
}: {
  changes: Change[];
  onHand: number;
  reorderPoint: number;
  unit: string | null;
  itemCreatedAt: string | null;
}) {
  const [range, setRange] = useState<RangeId>('90d');

  // Anchor "now" once at mount. The memo must be pure (react-hooks/purity),
  // and a per-recompute clock read also shifted the bucket window slightly
  // every time the inputs changed.
  const [now] = useState(() => Date.now());

  const { data, markers, yMax, hasHistory } = useMemo(() => {
    const sorted = changes
      .filter((c): c is Change & { created_at: string } => Boolean(c.created_at))
      .map((c) => ({ ...c, t: new Date(c.created_at).getTime() }))
      .sort((a, b) => a.t - b.t);

    const totalDelta = sorted.reduce((sum, c) => sum + c.quantity_delta, 0);
    const initial = onHand - totalDelta; // balance before the first recorded change

    const firstEventT = sorted[0]?.t ?? now;
    const createdT = itemCreatedAt ? new Date(itemCreatedAt).getTime() : firstEventT;
    const earliest = Math.min(createdT, firstEventT);

    const rangeDef = RANGES.find((r) => r.id === range)!;
    const rawStart = rangeDef.days != null ? now - rangeDef.days * DAY_MS : earliest;
    const start = Math.max(Math.floor(Math.max(rawStart, earliest) / DAY_MS) * DAY_MS, 0);

    // Daily buckets for short ranges, weekly once a range gets long enough that
    // a daily series would be noisy / heavy.
    const spanDays = Math.max(1, Math.ceil((now - start) / DAY_MS));
    const bucketMs = spanDays > 200 ? 7 * DAY_MS : DAY_MS;

    // stockAt(t): inferred on-hand as of time t.
    const stockAt = (t: number) =>
      initial + sorted.reduce((sum, c) => (c.t <= t ? sum + c.quantity_delta : sum), 0);

    const points: Point[] = [];
    let idx = 0;
    let running = initial;
    for (let t = start; t < now; t += bucketMs) {
      const end = t + bucketMs - 1;
      while (idx < sorted.length && sorted[idx]!.t <= end) {
        running += sorted[idx]!.quantity_delta;
        idx++;
      }
      points.push({ t, stock: Math.max(0, Math.round(running)) });
    }
    points.push({ t: now, stock: Math.max(0, onHand) });

    const markers = sorted
      .filter((c) => c.quantity_delta > 0 && REORDER_SOURCES.has(c.source ?? ''))
      .filter((c) => c.t >= start)
      .map((c) => ({ t: c.t, stock: Math.max(0, Math.round(stockAt(c.t))) }));

    const yMax = Math.max(reorderPoint, onHand, ...points.map((p) => p.stock), 1);
    return { data: points, markers, yMax, hasHistory: sorted.length > 0 };
  }, [changes, onHand, reorderPoint, range, itemCreatedAt, now]);

  const fmtDate = (t: number) =>
    new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const niceMax = Math.ceil(yMax * 1.15);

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
          <div style={{ fontSize: 16, fontWeight: 700 }}>Stock over time</div>
          <div style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>
            Reconstructed from every count and adjustment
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
            <AreaChart data={data} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
              <defs>
                <linearGradient id="stock-area" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#6FF1F4" stopOpacity={0.35} />
                  <stop offset="100%" stopColor="#6FF1F4" stopOpacity={0} />
                </linearGradient>
              </defs>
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
              <YAxis
                stroke="rgba(0,20,63,.4)"
                fontSize={11}
                allowDecimals={false}
                domain={[0, niceMax]}
                width={42}
              />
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
                  new Date(Number(t)).toLocaleDateString(undefined, {
                    weekday: 'short',
                    month: 'short',
                    day: 'numeric',
                  })
                }
                formatter={(value) => {
                  const qty = Number(value);
                  return [`${qty} ${pluralizeUnit(unit, qty)}`, 'On hand'];
                }}
              />
              {reorderPoint > 0 && (
                <ReferenceLine
                  y={reorderPoint}
                  stroke={NAVY}
                  strokeDasharray="4 4"
                  strokeOpacity={0.4}
                  label={{
                    value: `Reorder at ${reorderPoint}`,
                    position: 'insideBottomLeft',
                    fill: '#8189A1',
                    fontSize: 10,
                  }}
                />
              )}
              <Area
                type="stepAfter"
                dataKey="stock"
                stroke={TEAL}
                strokeWidth={2}
                fill="url(#stock-area)"
                isAnimationActive={false}
                name="On hand"
              />
              {markers.map((m, i) => (
                <ReferenceDot
                  key={i}
                  x={m.t}
                  y={m.stock}
                  r={4}
                  fill={NAVY}
                  stroke="#fff"
                  strokeWidth={1.5}
                />
              ))}
            </AreaChart>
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
              No stock history yet
            </div>
            <div style={{ fontSize: 12, color: 'var(--pm-ink-3)' }}>
              Counts will plot here after a camera scan or a couple of manual adjustments.
            </div>
          </div>
        )}
      </div>

      <div
        style={{ display: 'flex', gap: 18, fontSize: 12, color: 'var(--pm-ink-3)', marginTop: 12 }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 10, height: 2, background: TEAL }} /> On hand
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 8, height: 8, borderRadius: '50%', background: NAVY }} /> Reorder
          placed
        </div>
      </div>
    </section>
  );
}
