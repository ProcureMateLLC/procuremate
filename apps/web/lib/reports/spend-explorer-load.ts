import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { decimalToMinor, type Database } from '@procuremate/shared-types';
import { hasCapability } from '@/lib/auth/capabilities';
import type { SessionContext } from '@/lib/auth/session';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { restockAccessForSession } from '@/lib/buy/restock-preview-access';
import { readAllPages, KEYSET_PAGE_SIZE } from '@/lib/supabase/read-all-pages';
import {
  groupSpendAmounts,
  spendRequestSchema,
  type SpendMoney,
  type SpendRequest,
} from './spend-metrics';
import { loadSpendMetricsV1 } from './spend-metrics-load';
import { spendScopeFromSearch } from './spend-scope';

type Sb = SupabaseClient<Database>;
export interface SpendOption {
  value: string;
  label: string;
}
export interface PendingSpend {
  status: 'available' | 'restricted' | 'unavailable';
  count: number;
  amounts: SpendMoney[];
  unknown: number;
}
export async function canReviewSpend(sb: Sb, session: SessionContext) {
  return (
    session.role !== 'staff' &&
    (await restockAccessForSession()) &&
    (await hasCapability(sb, session.userId, 'invoice.confirm'))
  );
}

/** Private draft amounts are previews, never verified spend or a second ledger. */
export async function loadPendingSpend(
  sb: Sb,
  org: string,
  expectedCount: number,
  canReview: boolean,
): Promise<PendingSpend> {
  if (!canReview)
    return { status: 'restricted', count: expectedCount, amounts: [], unknown: expectedCount };
  try {
    const rows = await readAllPages<{
      id: string;
      gross: unknown;
      currency: unknown;
      exponent: unknown;
    }>('Pending purchase evidence', (cursor) => {
      let q = sb
        .from('invoice_capture_reviews')
        .select(
          'id,gross:document->amounts->>gross,currency:document->>currency,exponent:document->>currency_exponent',
        )
        .eq('organization_id', org)
        .in('state', ['pending', 'needs_review'])
        .order('id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) q = q.gt('id', cursor);
      return q;
    });
    // A queue changing during its separate read must not look like a reconciled total.
    if (rows.length !== expectedCount) throw new Error('Pending review population changed');
    const amounts: SpendMoney[] = [];
    let unknown = 0;
    for (const row of rows) {
      const parsed = z
        .object({
          gross: z.string(),
          currency: z.string().regex(/^[A-Z]{3}$/),
          exponent: z
            .string()
            .regex(/^\d+$/)
            .transform(Number)
            .pipe(z.number().int().min(0).max(18)),
        })
        .safeParse(row);
      if (!parsed.success) {
        unknown++;
        continue;
      }
      try {
        amounts.push({
          ...parsed.data,
          amountMinor: decimalToMinor(parsed.data.gross, parsed.data.exponent),
        });
      } catch {
        unknown++;
      }
    }
    return {
      status: 'available',
      count: rows.length,
      amounts: groupSpendAmounts(amounts),
      unknown,
    };
  } catch {
    return { status: 'unavailable', count: expectedCount, amounts: [], unknown: expectedCount };
  }
}

export async function loadSpendExplorer(
  sb: Sb,
  org: string,
  input: SpendRequest,
  canReview: boolean,
) {
  const scope = spendRequestSchema.parse({ ...input, cursor: null });
  const [current, cash, commitments, options] = await Promise.all([
    loadSpendMetricsV1(sb, org, scope),
    loadSpendMetricsV1(sb, org, { ...scope, dateBasis: 'payment_settlement_at' }),
    loadSpendMetricsV1(sb, org, { ...scope, dateBasis: 'commitment_at' }),
    loadSpendMetricsV1(sb, org, {
      ...scope,
      filters: {
        ...scope.filters,
        productIds: null,
        supplier: null,
        buyerScope: 'all',
        buyerId: null,
      },
    }),
  ]);
  const buyers = options.buckets.filter((b) => b.dimension === 'buyer' && b.key !== null);
  const names = new Map<string, string>();
  const buyerIds = [...new Set(buyers.flatMap((b) => (b.key ? [b.key] : [])))];
  for (let start = 0; start < buyerIds.length; start += 100) {
    const { data, error } = await sb
      .from('users')
      .select('id,name')
      .eq('organization_id', org)
      .in('id', buyerIds.slice(start, start + 100));
    if (error) throw new Error('Buyer filter options could not be loaded');
    for (const row of data ?? []) names.set(row.id, row.name ?? `Buyer ${row.id}`);
  }
  const choices = (dimension: 'product' | 'supplier' | 'buyer'): SpendOption[] =>
    [
      ...new Map(
        options.buckets
          .filter((b) => b.dimension === dimension && b.key !== null)
          .map((b) => [
            b.key!,
            {
              value: b.key!,
              label: dimension === 'buyer' ? (names.get(b.key!) ?? `Buyer ${b.key}`) : b.label,
            },
          ]),
      ).values(),
    ].sort((a, b) => a.label.localeCompare(b.label));
  return {
    scope,
    current,
    cash,
    commitments,
    options: {
      products: choices('product'),
      suppliers: choices('supplier'),
      buyers: choices('buyer'),
    },
    canReview,
    pending: await loadPendingSpend(sb, org, current.coverage.pendingReviewCount, canReview),
  };
}
export type SpendExplorerData = Awaited<ReturnType<typeof loadSpendExplorer>>;
export type PurchasingSummaryState =
  | { status: 'upgrade'; canManage: boolean }
  | { status: 'unavailable' }
  | {
      status: 'ready';
      current: SpendExplorerData['current'];
      cash: SpendExplorerData['cash'];
      commitments: SpendExplorerData['commitments'];
      pending: PendingSpend;
      canReview: boolean;
    };

export async function loadPurchasingSummary(
  sb: Sb,
  session: SessionContext,
): Promise<PurchasingSummaryState> {
  try {
    if ((await loadBillingPlan(sb, session.organizationId)).plan !== 'pro')
      return { status: 'upgrade', canManage: session.role !== 'staff' };
    const scope = spendScopeFromSearch();
    const [current, cash, commitments, canReview] = await Promise.all([
      loadSpendMetricsV1(sb, session.organizationId, scope),
      loadSpendMetricsV1(sb, session.organizationId, {
        ...scope,
        dateBasis: 'payment_settlement_at',
      }),
      loadSpendMetricsV1(sb, session.organizationId, { ...scope, dateBasis: 'commitment_at' }),
      canReviewSpend(sb, session),
    ]);
    return {
      status: 'ready',
      current,
      cash,
      commitments,
      canReview,
      pending: await loadPendingSpend(
        sb,
        session.organizationId,
        current.coverage.pendingReviewCount,
        canReview,
      ),
    };
  } catch {
    return { status: 'unavailable' };
  }
}
