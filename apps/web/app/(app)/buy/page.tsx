import { requireSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import {
  listPastOrders,
  getOptimizationMode,
  getLastScannedAt,
  getLastScanAnsweredAt,
} from '@/lib/recommendations/reads';
import { loadBuyBoard } from '@/lib/buy/board-load';
import { loadProductRoomRecords } from '@/lib/buy/reorder-board-load';
import { buildReorderBoard, summarizeReorderBoard } from '@/lib/buy/reorder-board';
import { loadShopExtras } from '@/lib/buy/shop-extras-load';
import { buildUnifiedFeed, restockKeyForCard } from '@/lib/buy/unified-board';
import { matchesFilter } from '@/lib/buy/shop-filter';
import { loadBuyAgainScopes } from '@/lib/buy/buy-again-load';
import { loadDealsBoard } from '@/lib/buy/deals-load';
import { toShopCardVM } from '@/lib/buy/shop-card-vm';
import type { ReorderByPlan } from '@/lib/buy-agent/reorder-by';
import { loadReorderByPlans } from '@/lib/buy-agent/reorder-by-load';
import { OrdersTab } from '@/components/buy/past-orders-tab';
import { loadOrderExecutions } from '@/lib/buy/order-execution-load';
import { MoveTab } from '@/components/buy/move-tab';
import { AutoScanTrigger } from '@/components/buy/auto-scan-trigger';
import { ScannedLabel } from '@/components/buy/scanned-label';
import { RestockShop } from '@/components/buy/restock-shop';
import { RestockComingSoon } from '@/components/buy/restock-coming-soon';
import { PageHeader } from '@/components/design/page-header';
import { restockAccessForSession } from '@/lib/buy/restock-preview-access';
import { loadShipToOptions } from '@/lib/ordering/ship-to-load';
import { loadConnections } from '@/lib/ordering/connections-load';
import { loadOpenOrders } from '@/lib/ordering/orders-load';
import { isZincTestMode, orderingEnabled } from '@/lib/ordering/config';
import { loadReceivingData } from '@/lib/receiving/deliveries-load';
import { ReceivingPanel } from '@/components/receiving/receiving-panel';
import { orderBucket } from '@/lib/buy/order-lifecycle';
import type { FilterCounts } from '@/components/buy/restock-filter';
import type { ShipToChoice } from '@/components/buy/restock-cart-drawer';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { nowMs } from '@/lib/dates';
import { logger } from '@/lib/logger';
import { loadPurchasingSummary } from '@/lib/reports/spend-explorer-load';
import { PurchasingSummary } from '@/components/reports/purchasing-summary';
import { buildRestockHealth } from '@/lib/buy/restock-health';
import { loadStockDiscrepancies } from '@/lib/inventory/stock-discrepancies-load';

export const dynamic = 'force-dynamic';

const STALE_MS = 24 * 60 * 60 * 1000;

async function countActiveInventory(
  sb: SupabaseClient<Database>,
  organizationId: string,
): Promise<number> {
  const { count, error } = await sb
    .from('inventory_items')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', organizationId)
    .is('removed_at', null);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export default async function BuyPage(props: {
  searchParams: Promise<{
    filter?: string;
    tab?: string;
    q?: string;
    ostatus?: string;
    focus?: string;
    add?: string;
    mode?: string;
    cart?: string;
    repeat?: string;
  }>;
}) {
  const params = await props.searchParams;

  // Receiving is an operational inventory workflow, not a gated savings
  // feature. It lives inside Restock as "On the way" but remains available even
  // when the purchasing preview is withheld.
  if (params.tab === 'receiving') {
    const session = await requireSession();
    const supabase = await createClient();
    const receiving = await loadReceivingData(supabase, session.organizationId);
    const receivingCount = receiving.deliveries.length + receiving.receivingStock.length;
    return (
      <>
        <Topbar scannedIso={null} />
        <RestockTabs active="receiving" receivingCount={receivingCount} />
        <ReceivingPanel
          {...receiving}
          add={params.add}
          mode={params.mode}
          canReviewPurchases={canAdminister(session.role) && (await restockAccessForSession())}
        />
      </>
    );
  }

  // Apply the rollout gate FIRST so a withheld session never pays
  // for the board's loads — and so /restock and /orders, which redirect here,
  // are covered by this one check rather than three. Server-side by
  // construction: the allowlist never reaches the browser, and there is no
  // client route to the board that skips this.
  if (!(await restockAccessForSession())) {
    return (
      <>
        <PageHeader title="Restock" subtitle="Coming soon" />
        <RestockComingSoon />
      </>
    );
  }

  const session = await requireSession();
  const supabase = await createClient();
  const activeTab =
    params.tab === 'past-orders' || params.tab === 'orders'
      ? 'orders'
      : params.tab === 'move'
        ? 'move'
        : 'shop';

  const purchasingSummary =
    activeTab === 'shop' ? await loadPurchasingSummary(supabase, session) : null;

  const mode = await getOptimizationMode(supabase, session.organizationId);
  const now = new Date(nowMs());
  const [
    board,
    records,
    extras,
    pastOrders,
    inventoryCount,
    lastScannedAt,
    scanAnsweredAt,
    openOrders,
    countHealth,
  ] = await Promise.all([
    loadBuyBoard(supabase, session.organizationId, mode),
    loadProductRoomRecords(supabase, session.organizationId),
    loadShopExtras(supabase, session.organizationId),
    listPastOrders(supabase, session.organizationId),
    countActiveInventory(supabase, session.organizationId),
    getLastScannedAt(supabase, session.organizationId),
    getLastScanAnsweredAt(supabase, session.organizationId),
    // "On the way" reflects the recommendation lifecycle (purchased/awaiting
    // receipt), so it's meaningful even for manual purchases — load it always.
    // Their quantities also lengthen the reorder-by dates below.
    loadOpenOrders(supabase, session.organizationId, { includeArrivals: true }),
    activeTab === 'shop'
      ? loadStockDiscrepancies(supabase, session.organizationId, { strict: true, now }).catch(
          () => null,
        )
      : null,
  ]);
  // The engine's records feed both the board and the reorder-by dates, so the
  // org's rows are read once.
  const reorderBoard = buildReorderBoard(records);

  const shouldAutoScan =
    inventoryCount > 0 &&
    (!lastScannedAt || nowMs() - new Date(lastScannedAt).getTime() > STALE_MS);

  const feed = buildUnifiedFeed({
    cards: board.cards,
    recsById: board.recsById,
    reorder: reorderBoard,
  });

  // Facet counts stay over the FULL feed — the chips are meant to show what
  // choosing them would reveal.
  const [dealsBoard, reorderByPlans] = await Promise.all([
    loadDealsBoard(supabase, session.organizationId, feed.cards, now.toISOString()),
    // When to order each product so it arrives before it runs out (PM-539), from
    // the records, board, offers and open orders already loaded. Only the Shop
    // tab's cards show it, so the other tabs skip the org-wide usage read. A
    // failed load costs the cards their date, never the board.
    activeTab === 'shop'
      ? loadReorderByPlans(supabase, session.organizationId, {
          records,
          board: reorderBoard,
          offers: extras,
          openOrders,
          categories: new Map(feed.cards.map((u) => [restockKeyForCard(u.card), u.card.category])),
          now,
          countHealth,
        }).catch((err: unknown) => {
          logger.error('buy board reorder-by load failed', {
            organizationId: session.organizationId,
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        })
      : new Map<string, ReorderByPlan>(),
  ]);
  const health = buildRestockHealth({
    records,
    inventoryCount,
    board: reorderBoard,
    plans: reorderByPlans,
    countHealth,
  });

  const buyAgain =
    activeTab === 'shop' && inventoryCount > 0
      ? await loadBuyAgainScopes(supabase, session.organizationId, now, {
          board: reorderBoard,
          plans: reorderByPlans,
          buyerId: session.userId,
        })
      : { team: [], buyer: [] };

  // PM-430: the chip counts derive from the same feed whose restockCount is
  // pinned to the engine summary, so the filter row, the tab badge, and Home
  // all quote one number for "products to buy".
  const filterCounts: FilterCounts = {
    all: feed.cards.length,
    critical: 0,
    reorder: 0,
    again: buyAgain.team.filter((line) => !line.hidden).length,
    deals: dealsBoard.count,
  };
  for (const u of feed.cards) {
    if (matchesFilter(u, 'critical')) filterCounts.critical += 1;
    if (matchesFilter(u, 'reorder')) filterCounts.reorder += 1;
  }

  // Both tab badges come from the SAME summary Home's "Critical — restock now"
  // and "Move instead of buy" cards read, so the two screens can never quote
  // different totals for the same work. They used to disagree: Shop counted
  // `feed.actionableCount` (anything short OR merely cheaper elsewhere) and Move
  // counted rebalance LINES, so Home said 17 short while Restock's badge said 18.
  // A badge on a nav tab answers "how much work is waiting", which is an engine
  // question — the grid below is still free to render savings cards that are not
  // shortages.
  const reorderSummary = summarizeReorderBoard(reorderBoard, null);
  const shopCount = reorderSummary.buy;
  const moveCount = reorderSummary.move;
  const receivingCount = pastOrders.items.filter(
    (order) => orderBucket(order.status) === 'awaiting_receipt',
  ).length;

  // Facets use the shared engine predicate; the client only selects these keys.
  const cardFacets = {
    critical: feed.cards
      .filter((u) => matchesFilter(u, 'critical'))
      .map((u) => u.card.canonicalKey),
    reorder: feed.cards.filter((u) => matchesFilter(u, 'reorder')).map((u) => u.card.canonicalKey),
  };
  const vms = feed.cards.map((u) => {
    const productHealth = health.products.get(restockKeyForCard(u.card));
    return toShopCardVM(
      u,
      board.recsById,
      extras.get(u.card.canonicalKey),
      productHealth?.reorderBy ?? null,
      productHealth?.stock,
    );
  });

  // Ordering context for the cart/checkout. When ordering is unconfigured the
  // reads are skipped; shopping and the saved cart remain available, while
  // checkout explains how to buy directly at the store.
  const orderingOn = orderingEnabled();
  const [shipToRows, connections] = orderingOn
    ? await Promise.all([
        loadShipToOptions(supabase, session.organizationId),
        loadConnections(supabase, session.organizationId),
      ])
    : [[], []];
  const shipToOptions: ShipToChoice[] = shipToRows.map((o) => ({
    locationId: o.locationId,
    name: o.name,
    complete: o.complete,
    preview: o.shipTo ? `${o.shipTo.line1}, ${o.shipTo.city} ${o.shipTo.state}` : null,
    draft: o.draft,
  }));
  const connectedRetailers = connections
    .filter((c) => c.status === 'active' && orderingOn)
    .map((c) => c.retailer);

  // Retailer-order execution (provider id / tracking / failure) for the Orders
  // tab, keyed by recommendation id. Skipped entirely when ordering is off.
  const executions =
    orderingOn && pastOrders.items.length > 0
      ? Object.fromEntries(
          (
            await loadOrderExecutions(
              supabase,
              session.organizationId,
              pastOrders.items.map((r) => r.id),
            )
          ).entries(),
        )
      : {};

  return (
    <>
      <AutoScanTrigger
        shouldAutoScan={shouldAutoScan && activeTab === 'shop' && canAdminister(session.role)}
      />
      {activeTab !== 'shop' ? (
        <>
          <Topbar
            scannedIso={scanAnsweredAt}
            buyCount={reorderSummary.buy}
            moveCount={moveCount}
            actionableCount={feed.actionableCount}
            totalSavings={feed.totalSavings}
          />
          <RestockTabs
            active={activeTab}
            shopCount={shopCount}
            critical={feed.stockoutCount > 0}
            moveCount={moveCount}
            receivingCount={receivingCount}
          />
        </>
      ) : null}

      {activeTab === 'shop' ? (
        <RestockShop
          cards={vms}
          hasInventory={inventoryCount > 0}
          health={health.summary}
          cardFacets={cardFacets}
          heading={
            <Topbar
              scannedIso={scanAnsweredAt}
              buyCount={reorderSummary.buy}
              moveCount={moveCount}
              actionableCount={feed.actionableCount}
              totalSavings={feed.totalSavings}
            />
          }
          tabs={
            <RestockTabs
              active="shop"
              shopCount={shopCount}
              critical={feed.stockoutCount > 0}
              moveCount={moveCount}
              receivingCount={receivingCount}
            />
          }
          filterCounts={filterCounts}
          purchasingSummary={
            purchasingSummary ? <PurchasingSummary state={purchasingSummary} /> : null
          }
          organizationId={session.organizationId}
          shipToOptions={shipToOptions}
          connectedRetailers={connectedRetailers}
          openOrderItemIds={[...new Set(openOrders.map((o) => o.inventoryItemId))]}
          orderingEnabled={orderingOn}
          testMode={orderingOn && isZincTestMode()}
          canDecide={canAdminister(session.role)}
          buyAgain={buyAgain}
          deals={dealsBoard}
          canSearchStores={canAdminister(session.role)}
          autoAddKey={params.cart}
        />
      ) : activeTab === 'move' ? (
        <MoveTab lines={reorderBoard.rebalances} focus={params.focus ?? null} />
      ) : (
        <>
          <OrdersTab
            items={pastOrders.items}
            count={pastOrders.count}
            subFilter={params.ostatus}
            executions={executions}
          />
        </>
      )}
    </>
  );
}

function RestockTabs({
  active,
  shopCount = 0,
  critical = false,
  moveCount = 0,
  receivingCount = 0,
}: {
  active: 'shop' | 'move' | 'receiving' | 'orders';
  shopCount?: number;
  critical?: boolean;
  moveCount?: number;
  receivingCount?: number;
}) {
  return (
    <nav className="buy-tabs" aria-label="Restock views">
      <a
        href="/buy"
        aria-current={active === 'shop' ? 'page' : undefined}
        className={`buy-tab ${active === 'shop' ? 'is-active' : ''}`}
      >
        Shop
        {shopCount > 0 ? (
          <span className={`buy-tab-count ${critical ? 'is-urgent' : ''}`}>{shopCount}</span>
        ) : null}
      </a>
      <a
        href="/buy?tab=move"
        aria-current={active === 'move' ? 'page' : undefined}
        className={`buy-tab ${active === 'move' ? 'is-active' : ''}`}
      >
        Move
        {moveCount > 0 ? <span className="buy-tab-count">{moveCount}</span> : null}
      </a>
      <a
        href="/buy?tab=receiving"
        aria-current={active === 'receiving' ? 'page' : undefined}
        className={`buy-tab ${active === 'receiving' ? 'is-active' : ''}`}
      >
        On the way
        {receivingCount > 0 ? <span className="buy-tab-count">{receivingCount}</span> : null}
      </a>
      <a
        href="/buy?tab=orders"
        aria-current={active === 'orders' ? 'page' : undefined}
        className={`buy-tab ${active === 'orders' ? 'is-active' : ''}`}
      >
        Orders
      </a>
    </nav>
  );
}

function Topbar({
  scannedIso,
  totalSavings = 0,
  buyCount = 0,
  moveCount = 0,
  actionableCount = 0,
}: {
  /** When a price scan last got an answer; null = no label. */
  scannedIso: string | null;
  totalSavings?: number;
  /** Engine buy count — the SAME number Home's "Critical — restock now" card
   *  and the Shop tab badge publish (PM-430: one number, one meaning). */
  buyCount?: number;
  moveCount?: number;
  actionableCount?: number;
}) {
  const parts: string[] = [];
  if (buyCount > 0) parts.push(`${buyCount} to buy`);
  if (moveCount > 0) parts.push(`${moveCount} to move`);
  if (totalSavings > 0) parts.push(`≈ $${totalSavings.toLocaleString()}/yr in savings`);
  if (parts.length === 0 && actionableCount > 0) {
    parts.push(`${actionableCount} recommendation${actionableCount === 1 ? '' : 's'}`);
  }
  const summary = parts.length > 0 ? parts.join(' · ') : null;

  return (
    <PageHeader
      title="Restock"
      subtitle={
        summary || scannedIso ? (
          <span className="restock-summary">
            {summary && <span>{summary}</span>}
            {/* No label until a scan has actually found an answer. */}
            {summary && scannedIso && <span className="restock-muted">·</span>}
            {scannedIso && (
              <span className="restock-muted">
                <ScannedLabel iso={scannedIso} />
              </span>
            )}
          </span>
        ) : null
      }
    />
  );
}
