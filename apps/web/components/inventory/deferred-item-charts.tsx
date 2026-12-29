'use client';

import dynamic from 'next/dynamic';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import type { PriceHistoryRow } from '@/components/inventory/price-history-chart';

interface StockChange {
  quantity_delta: number;
  created_at: string | null;
  source?: string | null;
}

interface UsageChange {
  inventory_item_id: string;
  quantity_delta: number;
  created_at: string;
}

const ItemStockChart = dynamic(
  () => import('@/components/inventory/item-stock-chart').then((module) => module.ItemStockChart),
  { ssr: false, loading: () => <ChartSkeleton /> },
);

const CategoryUsageChart = dynamic(
  () =>
    import('@/components/inventory/category-usage-chart').then(
      (module) => module.CategoryUsageChart,
    ),
  { ssr: false, loading: () => <ChartSkeleton /> },
);

const PriceHistoryChart = dynamic(
  () =>
    import('@/components/inventory/price-history-chart').then((module) => module.PriceHistoryChart),
  { ssr: false, loading: () => <ChartSkeleton /> },
);

function ChartSkeleton() {
  return <Skeleton label="Loading chart" style={{ height: 280, width: '100%' }} />;
}

/** Mount chart code only when its reserved box approaches the viewport. */
function DeferredChart({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const node = ref.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        setVisible(true);
        observer.disconnect();
      },
      { rootMargin: '320px 0px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return <div ref={ref}>{visible ? children : <ChartSkeleton />}</div>;
}

export function DeferredItemStockChart(props: {
  changes: StockChange[];
  onHand: number;
  reorderPoint: number;
  unit: string | null;
  itemCreatedAt: string | null;
}) {
  return (
    <DeferredChart>
      <ItemStockChart {...props} />
    </DeferredChart>
  );
}

export function DeferredCategoryUsageChart(props: {
  categoryName: string;
  itemId: string;
  changes: UsageChange[];
  unit: string | null;
}) {
  return (
    <DeferredChart>
      <CategoryUsageChart {...props} />
    </DeferredChart>
  );
}

export function DeferredPriceHistoryChart({ rows }: { rows: PriceHistoryRow[] }) {
  return (
    <DeferredChart>
      <PriceHistoryChart rows={rows} />
    </DeferredChart>
  );
}
