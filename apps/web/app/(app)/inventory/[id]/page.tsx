import Link from 'next/link';
import { PageHeader } from '@/components/design/page-header';
import { HistoryBackLink } from '@/components/design/back-link';
import { notFound } from 'next/navigation';
import { requireSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { hasCapability } from '@/lib/auth/capabilities';
import { createClient } from '@/lib/supabase/server';
import { deriveItemStatus, statusLabel, type ItemStatus } from '@/lib/inventory/status';
import { CategoryIcon, categoryKeyFor } from '@/components/inventory/category-icon';
import { ProductImage } from '@/components/buy/product-image';
import { pickItemPhoto } from '@/lib/inventory/item-photo';
import { countActiveRecommendationsForItem } from '@/lib/inventory/reads';
import { RemoveButton } from '@/components/inventory/remove-button';
import {
  DeferredCategoryUsageChart,
  DeferredItemStockChart,
  DeferredPriceHistoryChart,
} from '@/components/inventory/deferred-item-charts';
import { pluralizeUnit } from '@/lib/inventory/units';
import { LocationPin } from '@/components/locations/location-bits';
import { WhereToBuy } from '@/components/inventory/where-to-buy';
import { loadWatchedStores } from '@/lib/pricing/watched-stores-load';
import { InventoryTimeline } from '@/components/inventory/inventory-timeline';
import { RemovedByBreakdown } from '@/components/inventory/removed-by-breakdown';
import { ReorderPointStepper } from '@/components/inventory/reorder-point-stepper';
import { PriceMetricsCard } from '@/components/inventory/price-metrics-card';
import { loadPriceMetrics } from '@/lib/buy-agent/price-metrics-load';
import { loadPurchaseSignals } from '@/lib/buy-agent/purchase-signals-load';
import { PurchaseSignalsList } from '@/components/inventory/purchase-signals-list';
import { loadEligibleConsumption } from '@/lib/buy-agent/consumption-load';
import {
  analyzeConsumption,
  analyzeConsumptionWindow,
  consumptionCoverageLabel,
} from '@/lib/buy-agent/consumption-coverage';
import { loadCategoryUsage } from '@/lib/inventory/category-usage-load';
import { describeReorderBy, REORDER_BY_WINDOW_DAYS } from '@/lib/buy-agent/reorder-by';
import { loadItemReorderBy } from '@/lib/buy-agent/reorder-by-load';
import { loadItemIntelligenceV1 } from '@/lib/inventory/item-intelligence-load';
import {
  describeItemIntelligence,
  itemIntelligenceUnavailableView,
} from '@/lib/inventory/item-intelligence-view';
import { isUuid } from '@/lib/api/is-uuid';
import { ReorderByEvidenceList } from '@/components/buy/reorder-by-evidence';
import { httpUrlFrom } from '@/lib/pricing/findings';
import { buyLinkFor, moveTargetFor } from '@/lib/buy/issue-links';
import { restockAccessForSession } from '@/lib/buy/restock-preview-access';
import { loadProductRoomRecords, effectivePar } from '@/lib/buy/reorder-board-load';
import { buildItemVerdicts } from '@/lib/inventory/reorder-engine';
import { buildReorderBoard } from '@/lib/buy/reorder-board';
import {
  ACQUISITION_SOURCES,
  computeUsageTrend,
  humanizeChangeSource,
  lastChangeLine,
} from '@/lib/inventory/item-detail-stats';
import { logger } from '@/lib/logger';
import { AskArgusButton } from '@/components/chat/ask-argus-button';
import {
  buildItemOverviewPrompt,
  buildRecommendationPrompt,
  itemPagePrompts,
} from '@/lib/chat/page-prompts';
import { ArgusPageChips } from '@/components/chat/argus-page-chips';
import { buildRestockArgusPrompt } from '@procuremate/shared-types';
import { isoDaysAgo, nowMs } from '@/lib/dates';
import { stockDiscrepancyViewFor } from '@/lib/inventory/stock-discrepancies';
import { loadStockDiscrepancies } from '@/lib/inventory/stock-discrepancies-load';
import { StockDiscrepancyPill } from '@/components/inventory/stock-discrepancy-pill';
import { CountNowForm } from '@/components/inventory/count-now-form';
import { reviewReadingHref } from '@/lib/notifications/review-notice';

export const dynamic = 'force-dynamic';

export default async function ItemDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const session = await requireSession();
  // Five CTAs on this page point at the Restock board. While it's team-only they
  // are withheld or redirected rather than left to land on the coming-soon panel.
  const restockEnabled = await restockAccessForSession();
  const { id } = await params;
  const { tab: tabParam } = await searchParams;
  // Three calm views instead of one long scroll. Default to Overview.
  const tab =
    tabParam === 'activity' ? 'activity' : tabParam === 'pricing' ? 'pricing' : 'overview';
  const supabase = await createClient();
  const now = new Date(nowMs());

  const [
    { data: item },
    usage,
    { data: changesAll },
    cascadedRecsCount,
    watchedStores,
    canManageWatches,
    { data: priceHistory },
    priceMetrics,
    purchaseSignals,
    engineRecords,
    { data: lastPurchaseRows },
    { data: lastChangeRows },
    discrepancies,
  ] = await Promise.all([
    supabase
      .from('inventory_items')
      .select(
        'id, display_name, category, quantity_on_hand, reorder_point, unit, canonical_item_id, created_at, room_id, primary_vendor, rooms(name, location_id)',
      )
      .eq('id', id)
      .eq('organization_id', session.organizationId)
      .maybeSingle(),
    // This row's usage (PM-539): only real consumption — no transfers,
    // corrections or undone takes — over the same window as the reorder-by
    // date, so the pace here and that date cannot disagree. Best-effort: a
    // failed read says so on the usage card rather than taking down the page.
    loadEligibleConsumption(supabase, session.organizationId, {
      since: isoDaysAgo(REORDER_BY_WINDOW_DAYS),
      until: now.toISOString(),
      itemIds: [id],
    }).catch((err) => {
      logger.error('item usage load failed', {
        itemId: id,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }),
    // Full change log (ascending) — the chart reconstructs the running stock
    // level from this and the "All" range needs the complete history.
    supabase
      .from('inventory_changes')
      .select('quantity_delta, created_at, source')
      .eq('is_historical', false)
      .eq('inventory_item_id', id)
      .eq('organization_id', session.organizationId)
      .order('created_at', { ascending: true }),
    countActiveRecommendationsForItem(supabase, session.organizationId, id),
    // Where to buy (PM-540): the product's store prices from every room, each
    // with its date and last check, and which stores are watched. A failed read
    // renders "couldn't load", never the empty state.
    loadWatchedStores(supabase, session.organizationId, id, now.toISOString()).catch((err) => {
      logger.error('item watched stores load failed', {
        itemId: id,
        error: err instanceof Error ? err.message : String(err),
      });
      return 'unavailable' as const;
    }),
    // Choosing watched stores commits recurring paid research: owners and
    // managers with Restock only, the same gate as the save route.
    restockEnabled
      ? hasCapability(supabase, session.userId, 'vendor.manage').catch((err) => {
          logger.error('item watched stores capability check failed', {
            itemId: id,
            error: err instanceof Error ? err.message : String(err),
          });
          return false;
        })
      : false,
    supabase
      .from('vendor_prices')
      .select('unit_price, shipping, pack_size, quoted_at, source, image_url, vendors(name)')
      .eq('inventory_item_id', id)
      .eq('organization_id', session.organizationId)
      .is('comparison_evidence', null)
      .order('quoted_at', { ascending: true }),
    // Price-history metrics (PM-272) — same engine the /price-metrics endpoint
    // serves, loaded in-process here since this is already a server component.
    // Best-effort: a metrics hiccup must never take down the item page, but log
    // it so a systemic failure isn't hidden behind the card's "not enough
    // history" empty state forever.
    loadPriceMetrics(supabase, session.organizationId, id, new Date()).catch((err) => {
      logger.error('item price metrics load failed', {
        itemId: id,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }),
    // Purchase-timing signals (PM-261) — spikes, sustained climbs, good
    // prices, demand jumps, repeated seasonal patterns. Best-effort like the
    // two loads above; an empty list renders nothing.
    loadPurchaseSignals(supabase, session.organizationId, id, new Date()).catch((err) => {
      logger.error('item purchase signals load failed', {
        itemId: id,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }),
    // One read of the engine's product/room records; the pure builders below
    // derive BOTH the verdict (restock/move/ok) and the board's buy quantity
    // from it — the SAME source as the Buy board and dashboard, so this page's
    // recommendation can never contradict them. Best-effort like metrics: a
    // hiccup here must not take down the page.
    loadProductRoomRecords(supabase, session.organizationId).catch((err) => {
      logger.error('item verdict load failed', {
        itemId: id,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }),
    // Newest acquisition, queried directly: the full change log above is
    // ascending and PostgREST caps rows, so on a high-churn item the newest
    // purchases would be exactly the rows truncated away.
    supabase
      .from('inventory_changes')
      .select('quantity_delta, created_at, source')
      .eq('inventory_item_id', id)
      .eq('organization_id', session.organizationId)
      .gt('quantity_delta', 0)
      .in('source', [...ACQUISITION_SOURCES])
      .order('created_at', { ascending: false })
      .limit(1),
    // Newest change of any kind, for the line under the count. Queried directly
    // for the same reason as the acquisition above.
    supabase
      .from('inventory_changes')
      .select('quantity_delta, created_at, source')
      .eq('inventory_item_id', id)
      .eq('organization_id', session.organizationId)
      .order('created_at', { ascending: false })
      .limit(1),
    // PM-621: "Count may be off" or a corrected recount. Never throws.
    loadStockDiscrepancies(supabase, session.organizationId),
  ]);
  const discrepancy = stockDiscrepancyViewFor(discrepancies, id);

  if (!item) notFound();

  // The board is built once from the engine records and handed to the
  // reorder-by load, so this page never reads the org's records twice. The load
  // starts now and is awaited after the sibling and category reads below.
  const board = engineRecords ? buildReorderBoard(engineRecords) : null;
  const reorderByLoad =
    engineRecords && board
      ? (isUuid(item.canonical_item_id ?? '') ? loadItemIntelligenceV1 : loadItemReorderBy)(
          supabase,
          session.organizationId,
          {
            itemId: item.id,
            category: item.category,
            records: engineRecords,
            board,
            now,
            includePurchases: true,
          },
        ).catch((err) => {
          logger.error('item reorder-by load failed', {
            itemId: id,
            error: err instanceof Error ? err.message : String(err),
          });
          return 'unavailable' as const;
        })
      : ('unavailable' as const);

  // Same product across locations (§2.1: the same item lives as independent
  // records per location with their own counts). List every location that
  // stocks this canonical item so the detail card can show e.g. "10 in Room A,
  // 30 in Room B". Matched by canonical id; only shown when it spans >1 location.
  interface AcrossLocation {
    id: string;
    locationId: string | null;
    locationName: string;
    quantity: number;
    isCurrent: boolean;
  }
  let acrossLocations: AcrossLocation[] = [];
  if (item.canonical_item_id) {
    const { data: siblings } = await supabase
      .from('inventory_items')
      .select('id, quantity_on_hand, room_id, rooms(name)')
      .eq('organization_id', session.organizationId)
      .eq('canonical_item_id', item.canonical_item_id)
      .is('removed_at', null);
    acrossLocations = (siblings ?? [])
      .map((s) => {
        const sl = s.rooms;
        const nm = Array.isArray(sl) ? sl[0]?.name : sl?.name;
        return {
          id: s.id,
          locationId: s.room_id ?? null,
          locationName: nm ?? 'Unassigned',
          quantity: s.quantity_on_hand ?? 0,
          isCurrent: s.id === item.id,
        };
      })
      .sort((a, b) => b.quantity - a.quantity);
  }
  const isMultiLocation = acrossLocations.length > 1;

  // Category-level usage context (Fix Tracker item 9): every use of the items
  // sharing this item's category, so the detail page can chart this item's
  // usage against the whole category's trend. Consumption only (PM-551).
  // Best-effort, like the category read it replaced: a failed read leaves the
  // chart empty rather than taking down the page.
  const categoryName = item.category ?? null;
  const categoryUsage = await loadCategoryUsage(
    supabase,
    session.organizationId,
    categoryName,
  ).catch((err: unknown) => {
    logger.error('item category usage load failed', {
      itemId: id,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  });

  const intelligenceOrPlan = await reorderByLoad;
  const intelligence =
    intelligenceOrPlan && typeof intelligenceOrPlan === 'object' && 'version' in intelligenceOrPlan
      ? intelligenceOrPlan
      : null;
  const sourceControlled =
    intelligence?.stock.authority?.items.some(
      (row) => row.id === item.id && row.anchor_at !== null,
    ) ?? false;
  const sourceCountAction =
    session.role !== 'staff' ? (
      <Link href="/settings/purchasing#stock-authority-title" className="pm-teal-link">
        Review stock reconciliation
      </Link>
    ) : (
      <p>Ask a manager to review stock reconciliation in Purchasing settings.</p>
    );
  const reorderBy =
    intelligenceOrPlan === 'unavailable'
      ? null
      : intelligenceOrPlan && 'version' in intelligenceOrPlan
        ? intelligenceOrPlan.reorder.plan
        : intelligenceOrPlan;

  const rowUsage = usage?.get(item.id) ?? [];
  const usageAnalysis = analyzeConsumption(rowUsage);
  const usedPerWeek =
    usageAnalysis.unitsPerDay != null ? Math.round(usageAnalysis.unitsPerDay * 7 * 10) / 10 : null;
  const { status } = deriveItemStatus({
    quantity_on_hand: item.quantity_on_hand ?? 0,
    reorder_point: item.reorder_point,
    canonical_item_id: item.canonical_item_id,
    is_help_me: !item.canonical_item_id,
  });

  const onHand = item.quantity_on_hand ?? 0;
  const reorderAt = item.reorder_point ?? 0;
  const par = Math.max(reorderAt * 2, 10);
  const stockPct = Math.min(100, Math.max(0, Math.round((onHand / par) * 100)));
  const reorderPct = Math.min(100, Math.max(0, Math.round((reorderAt / par) * 100)));

  const loc = item.rooms;
  const room = Array.isArray(loc) ? (loc[0] ?? null) : loc;
  const locationName = room?.name ?? null;
  const isUnassigned = !item.room_id || (locationName ?? '').toLowerCase() === 'unassigned';
  const catKey = categoryKeyFor(item.category, item.display_name);
  const subtitle =
    [item.category ? capitalize(item.category) : null, locationName].filter(Boolean).join(' · ') ||
    'No category set yet';

  // "Last bought" means acquisitions (purchase / delivery / grant) — a transfer
  // into this room or a manual recount is not a purchase (PM-258).
  const lastPurchase = lastPurchaseRows?.[0] ?? null;
  const recentStart = new Date(now.getTime() - 14 * 86_400_000);
  const priorStart = new Date(now.getTime() - 28 * 86_400_000);
  const usageComparable =
    analyzeConsumptionWindow(rowUsage, recentStart, now).status === 'complete' &&
    analyzeConsumptionWindow(rowUsage, priorStart, recentStart).status === 'complete';
  const usageTrend = usageComparable
    ? computeUsageTrend(
        rowUsage.map((c) => ({
          quantity_delta: c.quantityDelta,
          created_at: c.createdAt.toISOString(),
        })),
        now,
      )
    : null;

  // Engine verdict for this stock row — restock (buy), move (internal transfer
  // covers it), or ok. An item missing from a LOADED map is not on the board
  // (e.g. soft-removed) → calm 'ok', never a fabricated buy. The naive
  // effectivePar fallback runs only when the records load itself errored.
  const productKey =
    item.canonical_item_id ?? `name:${(item.display_name ?? '—').toLowerCase().trim()}`;
  // The engine's own building for this row, so an unresolved room still finds
  // its buy line.
  const itemRecord = engineRecords?.find((r) => r.itemId === item.id) ?? null;
  const buildingId = itemRecord?.buildingId ?? room?.location_id ?? 'none';
  const verdict = engineRecords
    ? (buildItemVerdicts(engineRecords).get(item.id) ?? 'ok')
    : onHand < effectivePar(item.reorder_point)
      ? 'restock'
      : 'ok';
  // The board's buy quantity for this product+building — the SAME number the
  // Buy board card shows (every 'buy' decision lands in board.buys).
  const boardBuyQty =
    board?.buys.find((b) => b.productKey === productKey && b.buildingId === buildingId)?.buyQty ??
    null;
  // Deep link to this product's Move card (same token shape the dashboard uses),
  // or to the room itself when the board is withheld.
  const moveLink = moveTargetFor({
    restockEnabled,
    buildingId: room?.location_id ?? null,
    productKey,
    roomId: item.room_id ?? null,
  });
  // The engine owns the quantity. Failed reads never produce a guessed one-unit purchase.
  const recQty = boardBuyQty ?? 0;
  const primaryVendorName = (item.primary_vendor ?? '').trim().toLowerCase();
  // PM-520: the retailer photo most recently saved with one of this item's
  // store listings. Never a guess; no saved photo keeps the category icon.
  let itemPhoto = pickItemPhoto({ prices: priceHistory ?? [], listings: [] });
  // A pick with unknown shipping saves no price row, so its photo is kept with
  // the picked listing instead.
  if (!itemPhoto && item.canonical_item_id) {
    const { data: listings } = await supabase
      .from('item_identifiers')
      .select('selected_listing')
      .eq('organization_id', session.organizationId)
      .eq('canonical_item_id', item.canonical_item_id)
      .not('selected_listing', 'is', null);
    itemPhoto = pickItemPhoto({
      prices: [],
      listings: (listings ?? []).map((l) => l.selected_listing),
    });
  }
  const priceHistoryRows = (priceHistory ?? [])
    .map((r) => ({ r, url: httpUrlFrom(r.source) }))
    .filter((x): x is { r: (typeof x)['r']; url: string } => x.url != null)
    .map(({ r, url }) => {
      const v = Array.isArray(r.vendors) ? r.vendors[0] : r.vendors;
      const vendorName = v?.name ?? 'Unknown';
      return {
        vendorName,
        unitPrice: r.unit_price ?? 0,
        shipping: r.shipping ?? 0,
        packSize: r.pack_size ?? 1,
        quotedAt: r.quoted_at,
        sourceUrl: url,
        isPrimaryVendor: vendorName.trim().toLowerCase() === primaryVendorName,
      };
    });
  // The product's stores, cheapest delivered unit first (the loader's order).
  const watched = watchedStores ?? 'unavailable';
  const cheapestStore = watched === 'unavailable' ? null : (watched.stores[0] ?? null);
  const cheapestVendorName = cheapestStore?.vendorName ?? null;
  const bestPriceSentence = cheapestVendorName
    ? ` ${cheapestVendorName} has the best price we've found.`
    : '';
  // All counts on this page use the item's real tracking unit so it reads the
  // same as Ask Argus and the inventory list (no "units" vs "case" mismatch).
  const unitOf = (n: number) => pluralizeUnit(item.unit, n);

  // When to order so it arrives before this building runs out (PM-539). The
  // suggested quantity is the board's shortfall in whole packs of the Buy card's
  // offer. The hero names it in units only: the store it names is the cheapest
  // one with a product link, which can sell a different pack, so the packs stay
  // on the reorder card below.
  const reorderView = intelligence
    ? describeItemIntelligence(intelligence, unitOf)
    : intelligenceOrPlan === 'unavailable'
      ? itemIntelligenceUnavailableView()
      : reorderBy
        ? describeReorderBy(reorderBy, unitOf)
        : null;
  const heldAdvice =
    intelligenceOrPlan === 'unavailable' ||
    (intelligence
      ? intelligence.reorder.action === 'verify'
      : reorderBy?.status === 'insufficient_history' || reorderBy?.nextAction === 'set_target')
      ? reorderView
      : null;
  const orderQty = heldAdvice
    ? 0
    : intelligence
      ? (intelligence.reorder.units ?? 0)
      : (reorderBy?.suggested?.units ?? recQty);
  // At its target but used fast enough that the date says order soon: the hero
  // says so instead of "no action needed" beside a card that says "Order today".
  const okButDated = verdict === 'ok' && reorderView?.when != null ? reorderView : null;
  const okNeedsTarget = okButDated?.nextAction?.kind === 'set_target';

  return (
    <>
      <PageHeader
        back={<HistoryBackLink fallbackHref="/inventory" label="Back" />}
        media={
          <div
            className={itemPhoto ? 'pm-thumb has-photo' : 'pm-thumb'}
            style={{
              width: 64,
              height: 64,
              borderRadius: 16,
              background: itemPhoto ? 'var(--pm-image-plate)' : 'var(--pm-line-soft)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              overflow: 'hidden',
            }}
          >
            {itemPhoto ? (
              <ProductImage
                name={item.display_name}
                category={item.category}
                productUrl={null}
                imageUrl={itemPhoto}
                iconSize={32}
              />
            ) : (
              <CategoryIcon id={catKey} size={32} />
            )}
          </div>
        }
        title={item.display_name}
        subtitle={subtitle}
        actions={
          <>
            <AskArgusButton
              variant="ghost"
              label="Ask about this item"
              prompt={buildItemOverviewPrompt({
                name: item.display_name ?? 'this item',
                room: locationName,
              })}
            />
            <Link href={`/inventory/${item.id}/edit`} className="pm-btn">
              <PencilIcon /> Edit
            </Link>
            {restockEnabled ? (
              <Link
                href={buyLinkFor({ productName: item.display_name ?? '' })}
                className="pm-btn is-primary"
              >
                <CartIcon /> Reorder now
              </Link>
            ) : null}
            <RemoveButton
              itemId={item.id}
              itemName={item.display_name ?? 'this item'}
              cascadedRecsCount={cascadedRecsCount}
            />
          </>
        }
      />

      {/* The three questions people actually ask about one item — buy timing,
          price, and who's been using it — each backed by a real tool. */}
      <ArgusPageChips prompts={itemPagePrompts(item.display_name ?? 'this item')} />

      {/* Tab nav — segmented pill control (reuses the Buy board's tabs). Splits
          the page so each view answers one question instead of one long scroll. */}
      <div className="buy-tabs" role="tablist" aria-label="Item detail views">
        <TabLink href={`/inventory/${item.id}`} active={tab === 'overview'} label="Overview" />
        <TabLink
          href={`/inventory/${item.id}?tab=activity`}
          active={tab === 'activity'}
          label="Activity"
        />
        <TabLink
          href={`/inventory/${item.id}?tab=pricing`}
          active={tab === 'pricing'}
          label="Pricing"
        />
      </div>

      {tab === 'overview' && (
        <>
          {/* §2.4: legacy / unscoped items live in "Unassigned" — nudge to assign a real location. */}
          {isUnassigned && (
            <section
              className="pm-card"
              style={{
                marginBottom: 18,
                padding: '14px 18px',
                background: 'var(--pm-warn-bg)',
                borderColor: 'var(--pm-warn-bg)',
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <span style={{ fontSize: 13, color: 'var(--pm-warn)', fontWeight: 600 }}>
                This item isn&apos;t assigned to a location yet.
              </span>
              <Link
                href={`/inventory/${item.id}/edit`}
                className="pm-btn"
                style={{ marginLeft: 'auto', fontSize: 13 }}
              >
                Assign a location
              </Link>
            </section>
          )}

          {/* Top row: stock + Argus recommendation */}
          <div className="pm-grid-stock">
            <section className="pm-card is-white" id="current-count">
              <div
                style={{
                  fontSize: 11,
                  textTransform: 'uppercase',
                  letterSpacing: '.08em',
                  fontWeight: 600,
                  color: 'var(--pm-ink-3)',
                  marginBottom: 14,
                }}
              >
                On hand
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 6 }}>
                <div
                  style={{
                    fontSize: 48,
                    fontWeight: 800,
                    letterSpacing: '-0.03em',
                    color: 'var(--pm-navy)',
                    lineHeight: 1,
                  }}
                >
                  {item.quantity_on_hand == null ? 'Unknown' : onHand}
                </div>
                <div style={{ fontSize: 16, fontWeight: 500, color: 'var(--pm-ink-2)' }}>
                  {item.quantity_on_hand == null ? '' : unitOf(onHand)}
                </div>
                <span
                  className={`pm-pill ${statusPillClass(status)}`}
                  style={{ marginLeft: 'auto' }}
                >
                  <span className="pm-dot" />{' '}
                  {item.quantity_on_hand == null ? 'Count needed' : statusLabel(status)}
                </span>
              </div>
              <div style={{ fontSize: 13, color: 'var(--pm-ink-3)', marginBottom: 18 }}>
                {lastChangeLine(lastChangeRows?.[0] ?? null, now)}
              </div>
              {discrepancy ? (
                <div id="count-may-be-off" style={{ marginBottom: 18, display: 'grid', gap: 8 }}>
                  <div className="inv-status-pills">
                    <StockDiscrepancyPill discrepancy={discrepancy} placement="here" />
                    <span style={{ fontSize: 13, color: 'var(--pm-ink-2)' }}>
                      {discrepancy.sentence}
                    </span>
                  </div>
                  {discrepancy.tone === 'warn' ? (
                    <>
                      {sourceControlled ? (
                        sourceCountAction
                      ) : (
                        <CountNowForm
                          resultId={discrepancy.resultId}
                          itemId={item.id}
                          unit={item.unit}
                        />
                      )}
                      {discrepancy.resultId ? (
                        <Link
                          href={reviewReadingHref(discrepancy.resultId)}
                          style={{ fontSize: 13, color: 'var(--pm-ink-2)' }}
                          className="underline"
                        >
                          See what the camera saw
                        </Link>
                      ) : null}
                    </>
                  ) : null}
                </div>
              ) : null}
              {discrepancy?.tone !== 'warn' &&
                intelligence?.reorder.nextAction === 'verify_count' &&
                (sourceControlled ? (
                  sourceCountAction
                ) : (
                  <CountNowForm resultId={null} itemId={item.id} unit={item.unit} />
                ))}
              <div
                style={{
                  height: 8,
                  borderRadius: 4,
                  background: 'var(--pm-line-soft)',
                  overflow: 'hidden',
                  marginBottom: 8,
                  position: 'relative',
                }}
              >
                <div
                  style={{
                    position: 'absolute',
                    left: 0,
                    top: 0,
                    bottom: 0,
                    width: `${stockPct}%`,
                    background: stockBarColor(status),
                  }}
                />
                {reorderAt > 0 && (
                  <div
                    style={{
                      position: 'absolute',
                      left: `${reorderPct}%`,
                      top: -4,
                      bottom: -4,
                      width: 2,
                      background: 'var(--pm-navy)',
                    }}
                  />
                )}
              </div>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  fontSize: 11,
                  color: 'var(--pm-ink-3)',
                }}
              >
                <span>0</span>
                {/* With no par set, the status heuristic can still read "Getting
                    low" — claiming "Reorder at 0" next to it was the founder-
                    flagged contradiction. Say the truth instead. */}
                <span>{reorderAt > 0 ? `Reorder at ${reorderAt}` : 'No target level set'}</span>
                <span>{par}</span>
              </div>
              {/* Inline threshold control (PM-293) — the count above gives the
                  context for the number being set; writes ride the same PATCH →
                  update_inventory_metadata path as the full edit sheet. */}
              <div
                id="reorder-target"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  marginTop: 14,
                  paddingTop: 12,
                  borderTop: '1px solid var(--pm-line-soft)',
                }}
              >
                <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--pm-ink-2)' }}>
                  Reorder when below
                </span>
                <ReorderPointStepper itemId={item.id} value={reorderAt} />
              </div>
            </section>

            <section
              className="pm-card"
              style={{ background: 'var(--pm-navy)', color: '#fff', borderColor: 'var(--pm-navy)' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
                <div
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 8,
                    background: 'rgba(111,241,244,.15)',
                    display: 'grid',
                    placeItems: 'center',
                    color: 'var(--pm-aqua)',
                  }}
                >
                  <SparkleIcon />
                </div>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--pm-aqua)' }}>
                  Argus&apos;s recommendation
                </div>
              </div>
              {/* One source of truth: the copy below derives from the engine
                  verdict (buildItemVerdicts), never a re-implemented rule — so
                  it always agrees with the Buy board and the dashboard. */}
              <div
                style={{
                  fontSize: 20,
                  fontWeight: 700,
                  letterSpacing: '-0.01em',
                  lineHeight: 1.3,
                  marginBottom: 10,
                }}
              >
                {heldAdvice ? (
                  heldAdvice.headline
                ) : verdict === 'restock' ? (
                  <>
                    Order{' '}
                    <span style={{ color: 'var(--pm-aqua)' }}>
                      {orderQty} {unitOf(orderQty)}
                    </span>{' '}
                    {cheapestVendorName ? `from ${cheapestVendorName} ` : ''}
                    {reorderView?.when ?? 'soon'}.
                  </>
                ) : verdict === 'move' ? (
                  <>
                    <span style={{ color: 'var(--pm-violet)' }}>Move stock</span> from a sibling
                    room instead of buying.
                  </>
                ) : okButDated ? (
                  <>
                    {okNeedsTarget ? 'No target set' : 'Stocked to its target'}, but at this pace
                    you&apos;ll need to order{' '}
                    <span style={{ color: 'var(--pm-aqua)' }}>{okButDated.when}</span>.
                  </>
                ) : (
                  <>
                    You&apos;re stocked —{' '}
                    <span style={{ color: 'var(--pm-aqua)' }}>no action needed</span>.
                  </>
                )}
              </div>
              <div
                style={{
                  fontSize: 13,
                  color: 'rgba(255,255,255,.7)',
                  lineHeight: 1.55,
                  marginBottom: 18,
                }}
              >
                {heldAdvice
                  ? heldAdvice.detail
                  : verdict === 'move'
                    ? 'Another room in this building holds spare above its own target level — an internal move covers this shortfall for free.'
                    : verdict === 'restock'
                      ? reorderView?.when != null
                        ? `${reorderView.detail}${bestPriceSentence}`
                        : reorderView
                          ? `${reorderView.headline}. ${reorderView.detail}`
                          : `Below its target level.${bestPriceSentence}`
                      : okButDated
                        ? okButDated.detail
                        : `${onHand} ${unitOf(onHand)} on hand covers this item's target level. Argus will flag it here when that changes.`}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                {heldAdvice && (
                  <Link
                    href={
                      intelligence?.reorder.nextAction === 'verify_count'
                        ? sourceControlled && session.role !== 'staff'
                          ? '/settings/purchasing#stock-authority-title'
                          : '#current-count'
                        : '#reorder-by'
                    }
                    className="pm-btn is-aqua"
                  >
                    {intelligence?.reorder.nextAction === 'verify_count'
                      ? sourceControlled
                        ? 'Review stock sources'
                        : 'Verify count'
                      : 'Review evidence'}
                  </Link>
                )}
                {!heldAdvice && verdict === 'restock' && restockEnabled && (
                  <Link
                    href={buyLinkFor({ productName: item.display_name ?? '' })}
                    className="pm-btn is-aqua"
                  >
                    Reorder{cheapestVendorName ? ' at the best price' : ''}
                  </Link>
                )}
                {!heldAdvice && verdict === 'move' && (
                  <Link href={moveLink} className="pm-btn is-aqua">
                    See the move
                  </Link>
                )}
                {okButDated && (
                  <Link href="#reorder-target" className="pm-btn is-aqua">
                    {okNeedsTarget ? 'Set a target' : 'Raise the target'}
                  </Link>
                )}
                {/* The date card below explains the recommendation, so for a buy
                    the one Argus button finds the best way to make it (PM-542) —
                    for the people who can place the order. */}
                {!heldAdvice &&
                verdict === 'restock' &&
                restockEnabled &&
                canAdminister(session.role) ? (
                  <AskArgusButton
                    variant="aqua"
                    label="Ask Argus for the best option"
                    prompt={buildRestockArgusPrompt({
                      name: item.display_name ?? 'this item',
                      building: itemRecord?.buildingName ?? null,
                    })}
                  />
                ) : (
                  <AskArgusButton
                    variant="aqua"
                    label="Explain this recommendation"
                    prompt={
                      !heldAdvice && verdict === 'restock'
                        ? buildRecommendationPrompt({
                            name: item.display_name ?? 'this item',
                            room: locationName,
                            recQty: orderQty,
                            vendor: cheapestVendorName,
                          })
                        : buildItemOverviewPrompt({
                            name: item.display_name ?? 'this item',
                            room: locationName,
                          })
                    }
                  />
                )}
              </div>
            </section>
          </div>

          {/* When to order (PM-539): the date and every fact it rests on, for
              this item's building. No card for an internal move — the engine,
              not a date, answers that one. */}
          {reorderView && (
            <section className="pm-card is-white" id="reorder-by" style={{ marginBottom: 18 }}>
              <MiniLabel>Stock and purchasing</MiniLabel>
              <div
                style={{
                  fontSize: 20,
                  fontWeight: 700,
                  letterSpacing: '-0.01em',
                  marginBottom: 6,
                }}
              >
                {reorderView.headline}
              </div>
              <div style={{ fontSize: 13, color: 'var(--pm-ink-2)', marginBottom: 14 }}>
                {reorderView.detail}
              </div>
              <ReorderByEvidenceList view={reorderView} />
              {reorderView.nextAction && (
                <Link
                  href={
                    reorderView.nextAction.kind === 'set_target'
                      ? '#reorder-target'
                      : `/inventory/${item.id}?tab=pricing`
                  }
                  className="pm-btn is-sm"
                  style={{ marginTop: 14 }}
                >
                  {reorderView.nextAction.label}
                </Link>
              )}
            </section>
          )}

          {/* Same item across multiple locations (§2.1) */}
          {isMultiLocation && (
            <section className="pm-card is-glass" style={{ marginBottom: 18 }}>
              <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 2 }}>
                Across your locations
              </div>
              <div style={{ fontSize: 13, color: 'var(--pm-ink-3)', marginBottom: 8 }}>
                This item is stocked in {acrossLocations.length} locations — tap one to open its
                record.
              </div>
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {acrossLocations.map((l, i) => {
                  const inner = (
                    <>
                      <LocationPin />
                      <span style={{ fontWeight: 600, flex: 1, minWidth: 0 }}>
                        {l.locationName}
                        {l.isCurrent && (
                          <span className="pm-pill is-aqua" style={{ marginLeft: 8, fontSize: 11 }}>
                            this location
                          </span>
                        )}
                      </span>
                      <span style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                        {l.quantity}{' '}
                        <span style={{ fontWeight: 500, color: 'var(--pm-ink-3)', fontSize: 12 }}>
                          {unitOf(l.quantity)}
                        </span>
                      </span>
                    </>
                  );
                  const style: React.CSSProperties = {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '11px 0',
                    borderTop: i > 0 ? '1px solid var(--pm-line-soft)' : 'none',
                    color: 'inherit',
                    textDecoration: 'none',
                  };
                  return l.isCurrent ? (
                    <div key={l.id} style={style}>
                      {inner}
                    </div>
                  ) : (
                    <Link key={l.id} href={`/inventory/${l.id}`} style={style}>
                      {inner}
                    </Link>
                  );
                })}
              </div>
            </section>
          )}

          {/* Middle row: usage pace · best price · last bought */}
          <div className="pm-grid-3col">
            <div className="pm-card is-white">
              <MiniLabel>Usage pace</MiniLabel>
              {usedPerWeek != null ? (
                <>
                  <div style={{ fontSize: 22, fontWeight: 800, letterSpacing: '-0.02em' }}>
                    ~{usedPerWeek}/wk
                  </div>
                  {/* Real 14-day-vs-prior-14-day comparison — only shown when
                      there's a baseline (the old card said "Steady" always). */}
                  {usageTrend != null && (
                    <div
                      style={{
                        fontSize: 12,
                        color: usageTrend === 'up' ? 'var(--pm-warn)' : 'var(--pm-pos)',
                        marginTop: 4,
                      }}
                    >
                      {usageTrend === 'up'
                        ? 'Using more than usual'
                        : usageTrend === 'down'
                          ? 'Using less than usual'
                          : 'Steady this month'}
                    </div>
                  )}
                </>
              ) : usage === null ? (
                <div style={{ fontSize: 13, color: 'var(--pm-ink-3)', marginTop: 4 }}>
                  Usage couldn&apos;t load. Refresh to try again.
                </div>
              ) : (
                <div style={{ fontSize: 13, color: 'var(--pm-ink-3)', marginTop: 4 }}>
                  {usageAnalysis.observedUnits} units of eligible use recorded.
                </div>
              )}
              {usage !== null && (
                <p className="pm-type-callout mt-2 text-ink-2">
                  {consumptionCoverageLabel(usageAnalysis)}
                </p>
              )}
            </div>
            <div className="pm-card is-white">
              <MiniLabel>Best price found</MiniLabel>
              {cheapestStore ? (
                <>
                  <div style={{ fontSize: 22, fontWeight: 800, letterSpacing: '-0.02em' }}>
                    ${cheapestStore.packTotal.toFixed(2)}
                    <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--pm-ink-3)' }}>
                      {cheapestStore.packSize > 1 ? `/${cheapestStore.packSize}-pack` : '/ea'}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--pm-ink-3)', marginTop: 4 }}>
                    {cheapestStore.vendorName} · {cheapestStore.freshness.label}
                    {' · '}
                    <a
                      href={cheapestStore.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: 'var(--pm-accent)' }}
                    >
                      view
                    </a>
                  </div>
                </>
              ) : watched === 'unavailable' ? (
                <div style={{ fontSize: 13, color: 'var(--pm-ink-3)', marginTop: 4 }}>
                  Store prices couldn&apos;t load. Refresh to try again.
                </div>
              ) : (
                <div style={{ fontSize: 13, color: 'var(--pm-ink-3)', marginTop: 4 }}>
                  No store prices yet.{' '}
                  {restockEnabled ? (
                    <Link
                      href={buyLinkFor({ productName: item.display_name ?? '' })}
                      style={{ color: 'var(--pm-accent)' }}
                    >
                      Find prices on the Buy board →
                    </Link>
                  ) : null}
                </div>
              )}
            </div>
            <div className="pm-card is-white">
              <MiniLabel>Last bought</MiniLabel>
              {lastPurchase ? (
                <>
                  <div style={{ fontSize: 22, fontWeight: 800, letterSpacing: '-0.02em' }}>
                    {relativeWeek(lastPurchase.created_at)}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--pm-ink-3)', marginTop: 4 }}>
                    {lastPurchase.quantity_delta} {unitOf(lastPurchase.quantity_delta)}
                    {lastPurchase.source ? ` · ${humanizeChangeSource(lastPurchase.source)}` : ''}
                  </div>
                </>
              ) : (
                <div style={{ fontSize: 13, color: 'var(--pm-ink-3)', marginTop: 4 }}>
                  No purchases recorded yet — confirmed invoices and deliveries land here.
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {tab === 'activity' && (
        <>
          {/* /api/inventory/[id]/history.csv already existed with no caller —
              this item's full change log was exportable but unreachable. */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }}>
            <a href={`/api/inventory/${item.id}/history.csv`} className="pm-btn is-sm" download>
              Export history (CSV)
            </a>
          </div>

          {/* Per-item event stream — source of truth + accountability (PM-266). */}
          <InventoryTimeline itemId={item.id} />

          {/* Who's removed this item — the accountability breakdown (PM-266 Phase 4). */}
          <RemovedByBreakdown itemId={item.id} />

          {/* Stock-level chart (live, reconstructed from the change log) */}
          <DeferredItemStockChart
            changes={changesAll ?? []}
            onHand={onHand}
            reorderPoint={reorderAt}
            unit={item.unit}
            itemCreatedAt={item.created_at}
          />

          {/* Category-level usage context (Fix Tracker item 9) */}
          {categoryName && (
            <>
              <p className="pm-type-callout mt-2 text-ink-2">
                Category totals show recorded eligible use. Missing observations do not prove zero
                demand.
              </p>
              <DeferredCategoryUsageChart
                categoryName={categoryName}
                itemId={item.id}
                changes={categoryUsage}
                unit={item.unit}
              />
            </>
          )}
        </>
      )}

      {tab === 'pricing' && (
        <>
          <WhereToBuy
            itemId={item.id}
            productName={item.display_name ?? ''}
            view={watched}
            canManage={canManageWatches}
            restockEnabled={restockEnabled}
          />

          <PriceMetricsCard metrics={priceMetrics} timing={null} now={now.toISOString()}>
            <PurchaseSignalsList signals={purchaseSignals} />
          </PriceMetricsCard>

          <DeferredPriceHistoryChart rows={priceHistoryRows} />
        </>
      )}
    </>
  );
}

function TabLink({ href, active, label }: { href: string; active: boolean; label: string }) {
  return (
    <Link
      href={href}
      role="tab"
      aria-selected={active}
      aria-current={active ? 'page' : undefined}
      className={`buy-tab ${active ? 'is-active' : ''}`}
    >
      {label}
    </Link>
  );
}

function MiniLabel({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        fontSize: 11,
        textTransform: 'uppercase',
        letterSpacing: '.08em',
        fontWeight: 600,
        color: 'var(--pm-ink-3)',
        marginBottom: 8,
      }}
    >
      {children}
    </div>
  );
}

function statusPillClass(status: ItemStatus): string {
  if (status === 'running_low') return 'is-err';
  if (status === 'getting_low') return 'is-warn';
  if (status === 'help_me') return 'is-warn';
  // Unmeasured — the bare .pm-pill grey, neither a warning nor an earned green.
  if (status === 'no_target') return '';
  return 'is-pos';
}

function stockBarColor(status: ItemStatus): string {
  if (status === 'running_low') return 'var(--pm-err)';
  if (status === 'getting_low') return 'var(--pm-warn)';
  if (status === 'no_target') return 'var(--pm-ink-3)';
  return 'var(--pm-pos)';
}

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function relativeWeek(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  const weeks = Math.floor(ms / (7 * 86_400_000));
  if (weeks <= 0) return 'this week';
  if (weeks === 1) return '1 week ago';
  if (weeks < 8) return `${weeks} weeks ago`;
  const months = Math.round(weeks / 4);
  return `${months} ${months === 1 ? 'month' : 'months'} ago`;
}

function PencilIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 256 256" fill="currentColor">
      <path d="M227.31,73.37l-44.68-44.69a16,16,0,0,0-22.62,0L36.69,152A15.86,15.86,0,0,0,32,163.31V208a16,16,0,0,0,16,16H92.69A15.86,15.86,0,0,0,104,219.31L227.31,96A16,16,0,0,0,227.31,73.37Z" />
    </svg>
  );
}

function CartIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 256 256" fill="currentColor">
      <path d="M222.14,58.87A8,8,0,0,0,216,56H54.68L49.79,29.14A16,16,0,0,0,34.05,16H16a8,8,0,0,0,0,16H34.05l3.7,20.39,0,0L59,170a24,24,0,0,0,23.61,19.65h0a24,24,0,1,0,23,17.45h47.66a24,24,0,1,0,23-17.45A24,24,0,0,0,200,160H88.41a8,8,0,0,1-7.87-6.57L77.33,136H192.14a16,16,0,0,0,15.74-13.14l16-88A8,8,0,0,0,222.14,58.87Z" />
    </svg>
  );
}

function SparkleIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 256 256" fill="currentColor">
      <path d="M197.58,129.06,146,110l-19-51.62a15.92,15.92,0,0,0-29.88,0L78,110,26.42,129.06a15.92,15.92,0,0,0,0,29.88L78,178l19,51.62a15.92,15.92,0,0,0,29.88,0L146,178l51.62-19a15.92,15.92,0,0,0,0-29.88Z" />
    </svg>
  );
}
