'use client';

import { useMemo } from 'react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

/*
 * Per-item price history. Plots the landed price (unit + shipping) over time for
 * each vendor source, plus a savings-vs-baseline line (baseline = the current/
 * primary vendor's price over time, minus the cheapest found at each point).
 * Reads vendor_prices history (all rows, not just is_current).
 */

export interface PriceHistoryRow {
  vendorName: string;
  unitPrice: number;
  shipping: number;
  packSize: number;
  quotedAt: string; // ISO
  sourceUrl: string | null;
  isPrimaryVendor: boolean;
}

const NAVY = '#00143F';
const POS = '#1A9D6B';
const PALETTE = ['#14B5BA', '#7A5AF8', '#E8833A', '#D6409F', '#3A8DDE'];
const DAY_MS = 86_400_000;

export function PriceHistoryChart({ rows }: { rows: PriceHistoryRow[] }) {
  const { vendors, data, savingsData, findings, hasHistory } = useMemo(() => {
    const sorted = [...rows]
      .filter((r) => Boolean(r.quotedAt))
      .sort((a, b) => new Date(a.quotedAt).getTime() - new Date(b.quotedAt).getTime());

    const vendors = [...new Set(sorted.map((r) => r.vendorName))];

    // Bucket landed price per vendor per day (latest wins within a day).
    const byDay = new Map<number, Record<string, number>>();
    for (const r of sorted) {
      const day = Math.floor(new Date(r.quotedAt).getTime() / DAY_MS) * DAY_MS;
      const bucket = byDay.get(day) ?? {};
      bucket[r.vendorName] = r.unitPrice + r.shipping;
      byDay.set(day, bucket);
    }
    const data = [...byDay.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([t, prices]) => ({ t, ...prices }));

    // Savings = baseline (primary vendor landed) − cheapest found, per day.
    const savingsData = [...byDay.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([t, prices]) => {
        const primaryName = sorted.find((r) => r.isPrimaryVendor)?.vendorName;
        const values = Object.values(prices);
        const cheapest = Math.min(...values);
        const baseline =
          primaryName != null && prices[primaryName] != null
            ? prices[primaryName]
            : Math.max(...values);
        const savings = baseline != null ? Math.max(0, baseline - cheapest) : 0;
        return { t, savings: Math.round(savings * 100) / 100 };
      });

    // Findings list: every verified price finding, newest first, with the pack
    // (landed) price the user pays and a link to the listing.
    const findings = [...rows]
      .filter((r) => Boolean(r.quotedAt))
      .sort((a, b) => new Date(b.quotedAt).getTime() - new Date(a.quotedAt).getTime())
      .map((r) => ({
        ...r,
        packSize: Math.max(1, Math.round(r.packSize || 1)),
        packPrice: r.unitPrice * Math.max(1, Math.round(r.packSize || 1)) + r.shipping,
      }));

    return { vendors, data, savingsData, findings, hasHistory: sorted.length > 0 };
  }, [rows]);

  const fmtDate = (t: number) =>
    new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const colorFor = (vendorName: string) =>
    PALETTE[vendors.indexOf(vendorName) % PALETTE.length] ?? PALETTE[0];

  if (!hasHistory) {
    return (
      <section className="pm-card" style={{ marginBottom: 18 }}>
        <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 4 }}>Price history</div>
        <div style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>
          No price history yet — run Re-scan to start tracking prices over time.
        </div>
      </section>
    );
  }

  return (
    <section className="pm-card" style={{ marginBottom: 18 }}>
      <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 2 }}>Price history</div>
      <div style={{ fontSize: 13, color: 'var(--pm-ink-3)', marginBottom: 16 }}>
        Landed price per vendor over time
      </div>
      <div style={{ height: 200 }}>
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
            <YAxis stroke="rgba(0,20,63,.4)" fontSize={11} width={42} />
            <Tooltip
              labelFormatter={(t) => fmtDate(Number(t))}
              formatter={(v, name) => [`$${Number(v).toFixed(2)}`, name]}
              contentStyle={{
                background: '#fff',
                border: '1px solid var(--pm-line-soft)',
                borderRadius: 10,
                fontSize: 12,
                color: NAVY,
              }}
            />
            {vendors.map((vName, i) => (
              <Line
                key={vName}
                type="monotone"
                dataKey={vName}
                stroke={PALETTE[i % PALETTE.length]}
                strokeWidth={2}
                dot={{ r: 3 }}
                connectNulls
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>

      <div style={{ fontSize: 13, fontWeight: 700, margin: '18px 0 2px' }}>Savings over time</div>
      <div style={{ fontSize: 12, color: 'var(--pm-ink-3)', marginBottom: 12 }}>
        Your baseline price minus the cheapest verified option found
      </div>
      <div style={{ height: 160 }}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={savingsData} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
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
            <YAxis stroke="rgba(0,20,63,.4)" fontSize={11} width={42} />
            <Tooltip
              labelFormatter={(t) => fmtDate(Number(t))}
              formatter={(v) => [`$${Number(v).toFixed(2)}`, 'Savings']}
            />
            <Line
              type="monotone"
              dataKey="savings"
              stroke={POS}
              strokeWidth={2}
              dot={{ r: 3 }}
              isAnimationActive={false}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>

      {/* Every price finding for this item, newest first, with a link to the listing. */}
      <div style={{ fontSize: 13, fontWeight: 700, margin: '20px 0 6px' }}>
        Findings
        <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--pm-ink-3)', marginLeft: 8 }}>
          {findings.length} price{findings.length === 1 ? '' : 's'} found
        </span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {findings.map((f, i) => (
          <div
            key={`${f.vendorName}-${f.quotedAt}-${i}`}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              fontSize: 13,
              padding: '8px 0',
              borderTop: i > 0 ? '1px solid var(--pm-line-soft)' : 'none',
            }}
          >
            <span style={{ color: 'var(--pm-ink-3)', minWidth: 56, whiteSpace: 'nowrap' }}>
              {fmtDate(new Date(f.quotedAt).getTime())}
            </span>
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                background: colorFor(f.vendorName),
                flexShrink: 0,
              }}
            />
            <span style={{ fontWeight: 600, flex: 1, minWidth: 0 }}>
              {f.vendorName}
              {f.isPrimaryVendor && (
                <span style={{ marginLeft: 6, fontSize: 11, color: 'var(--pm-ink-3)' }}>
                  (current)
                </span>
              )}
            </span>
            <span
              style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
            >
              ${f.packPrice.toFixed(2)}
              {f.packSize > 1 && (
                <span style={{ fontWeight: 500, color: 'var(--pm-ink-3)', fontSize: 11 }}>
                  {' '}
                  / {f.packSize}-pack
                </span>
              )}
            </span>
            {f.sourceUrl && (
              <a
                href={f.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: 'var(--pm-accent)', whiteSpace: 'nowrap' }}
              >
                view ↗
              </a>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
