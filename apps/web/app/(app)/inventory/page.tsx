import Link from 'next/link';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { requireSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { deriveItemStatus, type ItemStatus } from '@/lib/inventory/status';
import { boardSeverity } from '@/lib/design/severity';
import {
  CategoryIcon,
  categoryKeyFor,
  type CategoryKey,
} from '@/components/inventory/category-icon';
import { AddItemSheet } from '@/components/inventory/add-item-sheet';
import { ArgusPageChips } from '@/components/chat/argus-page-chips';
import { inventoryListPrompts } from '@/lib/chat/page-prompts';
import { InventoryFilters, UNCATEGORIZED_FILTER } from './inventory-filters';
import { InventoryList } from '@/components/inventory/inventory-list';
import type { InventoryExportRow } from '@/components/inventory/lists-menu';
import { InventoryActionsMenu } from '@/components/inventory/inventory-actions-menu';
import { InventoryAttentionSummary } from '@/components/inventory/inventory-attention-summary';
import { InventoryViewToggle } from '@/components/inventory/inventory-view-toggle';
import { buildInventoryAttention, offersFromBuyCards } from '@/lib/inventory/attention';
import { loadEligibleConsumption } from '@/lib/buy-agent/consumption-load';
import { analyzeConsumption } from '@/lib/buy-agent/consumption-coverage';
import { REORDER_BY_WINDOW_DAYS } from '@/lib/buy-agent/reorder-by';
import { loadBuyBoard } from '@/lib/buy/board-load';
import { getOptimizationMode } from '@/lib/recommendations/reads';
import { INVENTORY_VIEW_COOKIE, resolveInventoryView } from '@/lib/inventory/view-preference';
import {
  listInventory,
  getPendingDetectionsForOrg,
  getPendingInferenceReviewPageForOrg,
} from '@/lib/inventory/reads';
import { resolveInventorySort, sortInventory } from '@/lib/inventory/sort';
import { loadItemVerdicts, loadReorderBoard } from '@/lib/buy/reorder-board-load';
import { attentionProductKeys } from '@/lib/buy/reorder-board';
import { combineVerdicts, type ItemVerdict } from '@/lib/inventory/reorder-engine';
import {
  combineStockDiscrepancies,
  stockDiscrepancyViewFor,
  type StockDiscrepancyView,
} from '@/lib/inventory/stock-discrepancies';
import { loadStockDiscrepancies } from '@/lib/inventory/stock-discrepancies-load';
import {
  aggregateByItem,
  countItemSeverity,
  type RoomSlice,
} from '@/lib/inventory/aggregate-by-item';
import { listLocations, type LocationRow } from '@/lib/locations/reads';
import { listBuildings } from '@/lib/locations/building-reads';
import { isReservedRoomName } from '@/lib/locations/reserved';
import { loadLastActivityByRoom, type LastActivityByRoom } from '@/lib/locations/activity-load';
import { RoomsOverview } from '@/components/locations/rooms-overview';
import { PageHeader } from '@/components/design/page-header';
import type { BuildingRollup, RoomRowData } from '@/lib/locations/room-overview';
import { ConflictModal } from '@/components/inventory/conflict-modal';
import { SetTargetLevelsButton } from '@/components/inventory/set-target-levels-dialog';
import { NeedsReviewModal } from '@/components/inventory/needs-review-modal';
import { UndoToast } from '@/components/inventory/undo-toast';
import { ReorderProposalModal } from '@/components/inventory/reorder-proposal-modal';
import { CameraInventoryRefresh } from '@/components/camera/camera-inventory-refresh';
import { restockAccessForSession } from '@/lib/buy/restock-preview-access';
import { AutonomousModeCard } from '@/components/camera/autonomous-mode-card';
import { loadAutonomousMode } from '@/lib/cameras/autonomous-mode-load';
import { isoDaysAgo } from '@/lib/dates';
import { loadItemPhotos } from '@/lib/inventory/item-photo-load';

export const dynamic = 'force-dynamic';

interface PendingProposal {
  id: string;
  suggestedValue: number;
  basis: { burnRatePerDay: number | null; leadDays: number; source: string };
}

interface InventoryRow {
  id: string;
  name: string;
  brand: string | null;
  vendor: string | null;
  /** inventory_items.last_updated_at — drives the "Recently updated" sort. */
  lastUpdatedAt: string | null;
  category: string | null;
  zone: string | null;
  locationId: string | null;
  locationName: string | null;
  /** canonical_item_id — drives the "By room" board's product key + movability. */
  canonicalItemId: string | null;
  quantity: number;
  unit: string;
  reorderPoint: number | null;
  status: ItemStatus;
  extendedStatus: ItemStatus | 'conflict' | 'needs_review';
  /** Buy-board-aligned action for a below-par row: purchase vs internal move. */
  verdict: ItemVerdict;
  /** PM-621: "Count may be off" or a corrected recount, beside the verdict. */
  discrepancy: StockDiscrepancyView | null;
  daysRemaining: number | null;
  daysLabel: string;
  usagePerWeek: number | null;
  iconKey: CategoryKey;
  /** PM-520: the retailer photo the item page shows (`pickItemPhoto`), else null. */
  imageUrl: string | null;
  pendingCount: number;
  pendingProposal: PendingProposal | null;
  /**
   * PM-167: set on a row that represents more than one underlying stock row
   * (the same item across rooms, or pre-Layer-3 same-room duplicates). When
   * present with >1 room it drives the rooms dropdown; the row is read-only
   * (inline adjust/move/remove are per-room, reached by drilling into a room).
   */
  rooms?: RoomSlice[];
  isAggregate?: boolean;
  /** The underlying per-room stock records, so an aggregate can expand into
   * editable per-room sub-rows. Only set on aggregate rows. */
  members?: InventoryRow[];
}

const TAB_KEYS = ['all', 'low', 'out', 'suggestions'] as const;
type TabKey = (typeof TAB_KEYS)[number];

/**
 * The reorder engine's product key for an inventory row — the canonical id, or a
 * normalized name for uncanonicalized items. Mirrors `loadProductRoomRecords` so a
 * row can be matched against the reorder board's flagged products (the "Low stock"
 * tab + count). Keep in step with that loader if the key ever changes.
 */
function productKeyOf(r: { canonicalItemId: string | null; name: string }): string {
  return r.canonicalItemId ?? `name:${r.name.toLowerCase().trim()}`;
}

export default async function InventoryPage(props: {
  searchParams: Promise<{
    tab?: string;
    q?: string;
    sort?: string;
    zone?: string;
    location?: string;
    building?: string;
    category?: string;
    add?: string;
    conflict?: string;
    review?: string;
    reviewPage?: string;
    camera?: string;
    reviewRoom?: string;
    detectionIndex?: string;
    undo?: string;
    undoName?: string;
    cascaded?: string;
    proposal?: string;
    view?: string;
  }>;
}) {
  const session = await requireSession();
  const supabase = await createClient();
  const restockEnabled = await restockAccessForSession();
  const params = await props.searchParams;
  // Camera review is its own queue now (`/inventory/review`). Every camera
  // panel, bell row, push route and email that ever linked to the old tab keeps
  // working through this redirect rather than through a second copy of the
  // queue living on here.
  if (params.tab === 'needs_review') {
    const forwarded = new URLSearchParams();
    for (const key of [
      'reviewPage',
      'review',
      'detectionIndex',
      'add',
      'reviewRoom',
      'camera',
    ] as const) {
      const value = params[key];
      if (typeof value === 'string' && value) forwarded.set(key, value);
    }
    const query = forwarded.toString();
    redirect(query ? `/inventory/review?${query}` : '/inventory/review');
  }
  const activeTab: TabKey = (TAB_KEYS as readonly string[]).includes(params.tab ?? '')
    ? (params.tab as TabKey)
    : 'all';

  const since = isoDaysAgo(REORDER_BY_WINDOW_DAYS);
  // Fetch the full set (not server-filtered by location) so the filter-chip
  // below-par badges can count every location; the table itself filters by the
  // active location in-memory below.
  // A soft-removed item is already committed by the time the Undo toast shows
  // (the toast's Undo restores it), so no optimistic filtering is needed here.
  const items = await listInventory(supabase, session.organizationId, {
    zoneId: params.zone,
    search: params.q,
  });

  // Only offer Undo for rows that are still removed — a stale ?undo= URL
  // (back-navigation, reload after a restore) must not show a false "Removed"
  // toast whose Undo can only fail. `typeof` guard: a repeated param arrives as
  // an array at runtime despite the string annotation.
  let undoIds: string[] = [];
  if (typeof params.undo === 'string' && params.undo) {
    const { data: removedRows } = await supabase
      .from('inventory_items')
      .select('id')
      .in('id', params.undo.split(','))
      .eq('organization_id', session.organizationId)
      .not('removed_at', 'is', null);
    undoIds = (removedRows ?? []).map((r) => r.id);
  }

  const [
    consumption,
    { data: zoneRows },
    locations,
    buildings,
    pendingMap,
    agentReviewPage,
    { data: proposalRows },
    verdicts,
    reorderBoard,
    discrepancies,
    autonomousMode,
  ] = await Promise.all([
    // Usage is consumption only (PM-551): moves between rooms, undone changes
    // and corrections are not stock being used.
    loadEligibleConsumption(supabase, session.organizationId, { since }),
    supabase.from('zones').select('id, label').eq('organization_id', session.organizationId),
    listLocations(supabase, session.organizationId),
    listBuildings(supabase, session.organizationId),
    getPendingDetectionsForOrg(supabase, session.organizationId),
    getPendingInferenceReviewPageForOrg(
      supabase,
      session.organizationId,
      Number(params.reviewPage ?? 1),
    ),
    supabase
      .from('reorder_threshold_proposals')
      .select('id, inventory_item_id, suggested_value, basis')
      .eq('organization_id', session.organizationId)
      .eq('status', 'pending'),
    loadItemVerdicts(supabase, session.organizationId),
    loadReorderBoard(supabase, session.organizationId),
    loadStockDiscrepancies(supabase, session.organizationId),
    loadAutonomousMode(supabase, session.organizationId),
  ]);

  const zoneById = new Map<string, string>(
    (zoneRows ?? []).map((z) => [z.id, z.label] as [string, string]),
  );

  const proposalsByItem = new Map<string, PendingProposal>(
    (proposalRows ?? []).map((p) => [
      p.inventory_item_id,
      {
        id: p.id,
        suggestedValue: p.suggested_value,
        basis: p.basis as PendingProposal['basis'],
      },
    ]),
  );

  // A missing photo is never worth failing the list: the category icon shows.
  const photos = await loadItemPhotos(
    supabase,
    session.organizationId,
    items.map((it) => ({ id: it.id, canonical_item_id: it.canonical_item_id ?? null })),
  ).catch(() => new Map<string, string>());

  const rows: InventoryRow[] = items.map((it) => {
    const rate = analyzeConsumption(consumption.get(it.id) ?? []).unitsPerDay;
    const usagePerWeek = rate != null ? Math.round(rate * 7 * 10) / 10 : null;
    const { status, daysRemaining, daysLabel } = deriveItemStatus({
      quantity_on_hand: it.quantity_on_hand ?? 0,
      reorder_point: it.reorder_point,
      canonical_item_id: it.canonical_item_id,
      unitsPerDay: rate,
      is_help_me: !it.canonical_item_id,
    });
    const pending = pendingMap[it.id] ?? [];
    const extendedStatus: InventoryRow['extendedStatus'] =
      pending.length > 0 ? 'needs_review' : it.urgency_frozen ? 'conflict' : status;
    const loc = Array.isArray(it.location) ? it.location[0] : it.location;
    return {
      id: it.id,
      name: it.display_name ?? '—',
      brand: it.brand ?? null,
      vendor: it.primary_vendor ?? null,
      lastUpdatedAt: it.last_updated_at ?? null,
      category: it.category ?? null,
      zone: it.zone_id ? (zoneById.get(it.zone_id) ?? null) : null,
      locationId: it.room_id ?? null,
      locationName: loc?.name ?? null,
      canonicalItemId: it.canonical_item_id ?? null,
      quantity: it.quantity_on_hand ?? 0,
      unit: it.unit?.trim() ?? '',
      reorderPoint: it.reorder_point,
      status,
      extendedStatus,
      daysRemaining,
      daysLabel,
      usagePerWeek,
      iconKey: categoryKeyFor(it.category, it.display_name),
      imageUrl: photos.get(it.id) ?? null,
      pendingCount: pending.length,
      pendingProposal: proposalsByItem.get(it.id) ?? null,
      verdict: verdicts.get(it.id) ?? 'ok',
      discrepancy: stockDiscrepancyViewFor(discrepancies, it.id),
    };
  });

  // View scoping is decided up front: it controls whether the list — and the
  // tab/stat counts derived from it — collapse to one row per item.
  const activeLocation = params.location ?? null;
  // Hide the Location column when scoped to one location (§5.3) or in the
  // suggestions view (its own row layout). This is also the signal to aggregate.
  const showLocationCol = activeTab !== 'suggestions' && !activeLocation;

  // PM-167 (Layer 2): in the cross-location list view, collapse the same item to
  // one row (sum quantity, recompute status on the totals, list its rooms) so
  // duplicates and multi-room items no longer appear as separate rows. The counts
  // below derive from this SAME set, so the tab/stat numbers match the rows shown.
  // Single-member groups pass through untouched (inline actions unchanged).
  const aggregateRows = (src: InventoryRow[]): InventoryRow[] => {
    const byId = new Map(src.map((r) => [r.id, r] as const));
    return aggregateByItem(src).map((agg): InventoryRow => {
      const rep = agg.representative;
      if (agg.memberIds.length === 1) return rep;
      const members = agg.memberIds.map((id) => byId.get(id)!);
      const anyReorder = members.some((m) => m.reorderPoint != null);
      const reorderPoint = anyReorder
        ? members.reduce((s, m) => s + (m.reorderPoint ?? 0), 0)
        : null;
      const rate = agg.memberIds.every((id) => (consumption.get(id)?.length ?? 0) > 0)
        ? analyzeConsumption(agg.memberIds.flatMap((id) => consumption.get(id) ?? [])).unitsPerDay
        : null;
      const { status, daysRemaining, daysLabel } = deriveItemStatus({
        quantity_on_hand: agg.totalQuantity,
        reorder_point: reorderPoint,
        canonical_item_id: rep.canonicalItemId,
        unitsPerDay: rate,
        is_help_me: !rep.canonicalItemId,
      });
      const pendingCount = members.reduce((s, m) => s + m.pendingCount, 0);
      const extendedStatus: InventoryRow['extendedStatus'] =
        pendingCount > 0
          ? 'needs_review'
          : members.some((m) => m.extendedStatus === 'conflict')
            ? 'conflict'
            : status;
      return {
        ...rep,
        id: agg.primaryId,
        quantity: agg.totalQuantity,
        reorderPoint,
        status,
        extendedStatus,
        daysRemaining,
        daysLabel,
        usagePerWeek: rate != null ? Math.round(rate * 7 * 10) / 10 : null,
        pendingCount,
        pendingProposal: members.find((m) => m.pendingProposal)?.pendingProposal ?? null,
        // The same product in several rooms: any room's photo is the product's.
        imageUrl: rep.imageUrl ?? members.find((m) => m.imageUrl)?.imageUrl ?? null,
        // An aggregate is as fresh as its most recently touched room, not as
        // whichever row happened to be picked as the representative.
        lastUpdatedAt: members.reduce<string | null>(
          (latest, m) =>
            m.lastUpdatedAt && (!latest || m.lastUpdatedAt > latest) ? m.lastUpdatedAt : latest,
          null,
        ),
        // One row spans several room records — roll their verdicts up (a buy wins
        // over a move) so the pill matches what drilling into the rooms shows.
        verdict: combineVerdicts(members.map((m) => m.verdict)),
        // One flag for the row: a reading still waiting in any room comes first.
        discrepancy: combineStockDiscrepancies(members.map((m) => m.discrepancy)),
        rooms: agg.rooms,
        isAggregate: true,
        members,
      };
    });
  };
  // The set the list renders AND the counts are computed from.
  const displayItems = showLocationCol ? aggregateRows(rows) : rows;

  // "Tracked" counts distinct items (canonical groups + each uncanonicalized row)
  // in the cross-location view, or the visible rows when scoped to one location.
  const totalCount = showLocationCol
    ? countItemSeverity(
        rows.map((r) => ({
          canonicalItemId: r.canonicalItemId,
          quantity: r.quantity,
          reorderPoint: r.reorderPoint,
        })),
      ).tracked
    : displayItems.length;

  // Legacy list deep links can still scope a building, while the default page is
  // the complete rooms-first overview.
  const activeBuilding =
    params.building && buildings.some((b) => b.id === params.building) ? params.building : null;

  const attentionKeys = attentionProductKeys(reorderBoard, activeBuilding);

  const roomBuilding = new Map(locations.map((l) => [l.id, l.buildingId] as const));
  // Options for the per-row location quick-select dropdown (§5.3).
  const locationOptions = locations.map((l) => ({ id: l.id, name: l.name }));
  // §2.4: surface legacy/unscoped items parked in "Unassigned" so the user can
  // move them into a real room. Only nudge when not already viewing Unassigned.
  const unassignedLocation = locations.find((l) => l.name.toLowerCase() === 'unassigned');
  const unassignedCount = unassignedLocation
    ? rows.filter((r) => r.locationId === unassignedLocation.id).length
    : 0;

  // Distinct categories present in the inventory, for the category filter (§5).
  // Dedupe case-insensitively (and trim) so stored variants like "food" / "Food "
  // collapse to a single option instead of showing redundant entries.
  const categoryOptions = Array.from(
    displayItems
      .map((r) => r.category)
      .filter((c): c is string => !!c && c.trim().length > 0)
      .reduce((map, c) => {
        const key = c.trim().toLowerCase();
        if (!map.has(key)) map.set(key, c.trim());
        return map;
      }, new Map<string, string>())
      .values(),
  ).sort((a, b) => a.localeCompare(b));
  const hasUncategorized = displayItems.some((r) => !r.category || r.category.trim().length === 0);
  const activeCategory = params.category ?? '';
  const activeSort = resolveInventorySort(params.sort);

  const filtered = displayItems.filter((r) => {
    // "Low stock" = the products the reorder engine flags for a buy or a move, so
    // the rows shown match the headline count (and never strand an above-par
    // "getting low" item with no recommended action).
    if (activeTab === 'low' && !attentionKeys.has(productKeyOf(r))) return false;
    if (activeTab === 'out' && r.quantity > 0) return false;
    if (activeTab === 'suggestions' && !r.pendingProposal) return false;
    if (activeLocation && r.locationId !== activeLocation) return false;
    if (activeBuilding && (!r.locationId || roomBuilding.get(r.locationId) !== activeBuilding))
      return false;
    if (activeCategory === UNCATEGORIZED_FILTER) {
      if ((r.category ?? '').trim().length > 0) return false;
    } else if (
      activeCategory &&
      (r.category ?? '').trim().toLowerCase() !== activeCategory.trim().toLowerCase()
    ) {
      return false;
    }
    if (params.q && !r.name.toLowerCase().includes(params.q.toLowerCase())) return false;
    return true;
  });

  // The list header used to claim "Sort: Recent scan" while the rows came back
  // alphabetically. The order is now whatever the control actually says.
  const sorted = sortInventory(activeSort, filtered);

  // The badge counts every decision waiting on a person, across BOTH ingestion
  // paths: webcam detections (camera_events, keyed to an item row) and camera-
  // agent deltas (inference_results, which often have no item row at all). They
  // used to be counted separately on different surfaces, so an org running the
  // agent saw "0 to review" while inference_results filled up.
  const canManage = session.role !== 'staff';
  // A list-only filter has to land in the item list or it would not apply.
  // Modals (add/conflict/review/proposal) are overlays and deliberately do NOT
  // count: switching the page out from under an open sheet loses the user's place.
  const hasListFilters =
    activeTab !== 'all' ||
    Boolean(params.q) ||
    Boolean(params.category) ||
    Boolean(params.location) ||
    Boolean(params.zone);
  const view = resolveInventoryView({
    viewParam: params.view,
    cookieView: (await cookies()).get(INVENTORY_VIEW_COOKIE)?.value,
    hasListFilters,
  });
  const showOverview = view === 'room';

  // §2.4 nudge — shown in BOTH views so unplaced stock isn't a dead end on the
  // board (where room_id-null items have no pill). Links into the List, filtered
  // to Unassigned.
  const unassignedNudge =
    unassignedLocation && unassignedCount > 0 && activeLocation !== unassignedLocation.id ? (
      <Link
        className="inv-unassigned-nudge"
        href={`/inventory?view=list&location=${unassignedLocation.id}`}
      >
        {unassignedCount} {unassignedCount === 1 ? 'item is' : 'items are'} in Unassigned — assign
        them to a location →
      </Link>
    ) : null;

  // Export always reflects the full per-room inventory (not the current filter),
  // so a download is the whole picture regardless of which tab/room is in view.
  const exportRows: InventoryExportRow[] = rows.map((r) => ({
    name: r.name,
    category: r.category,
    location: r.locationName,
    quantity: r.quantity,
    unit: r.unit,
    par: r.reorderPoint,
    status: r.status,
    daysRemaining: r.daysRemaining,
    daysLabel: r.daysLabel,
  }));

  // A buy row is supposed to show what it is about to spend, which means the
  // verified price the Buy board already computes. Loaded only when there IS
  // something to buy and the session can actually act on it — a gated org or a
  // fully-stocked one pays nothing for a price it would never be shown.
  const canRestock = restockEnabled && canManage;
  const attentionOffers =
    !showOverview && canRestock && reorderBoard.buys.length > 0
      ? offersFromBuyCards(
          (
            await loadBuyBoard(
              supabase,
              session.organizationId,
              await getOptimizationMode(supabase, session.organizationId),
            )
          ).cards,
        )
      : undefined;
  const attentionRows = buildInventoryAttention(reorderBoard, canRestock, attentionOffers);
  const overviewRooms = locations.filter(
    (room) => !isReservedRoomName(room.name) || rows.some((row) => row.locationId === room.id),
  );
  const lastActivity = showOverview
    ? await loadLastActivityByRoom(
        supabase,
        session.organizationId,
        overviewRooms.map((room) => room.id),
      )
    : { byRoom: new Map(), failedRoomIds: new Set<string>() };
  const roomRows = buildRoomRows({
    rooms: overviewRooms,
    inventory: rows,
    buildings,
    activity: lastActivity,
  });
  const buildingRollups = buildBuildingRollups(roomRows, buildings);
  // PM-432: any stock row without a target level (null or 0) means the review
  // flow has something to offer — the same definition the rollups' "Target
  // levels n/m" chips count against.
  const unsetParCount = rows.filter((r) => (r.reorderPoint ?? 0) <= 0).length;
  const hasCameraActivity =
    locations.some((room) => room.cameraIds.length > 0) ||
    Object.values(pendingMap).some((detections) => detections.length > 0) ||
    agentReviewPage.total > 0;
  // Mark this completed server read so reconnect waits for a fresh RSC payload.
  // eslint-disable-next-line react-hooks/purity
  const snapshotAt = Date.now();

  return (
    <>
      {hasCameraActivity ? <CameraInventoryRefresh snapshotAt={snapshotAt} /> : null}
      {/* One title for both views (D2). "Add building" lives in the ＋ menu. */}
      <PageHeader
        title="Inventory"
        subtitle={
          showOverview
            ? 'Find your room. See what needs attention.'
            : 'Every item you track, and what needs attention.'
        }
        actions={
          <InventoryActionsMenu
            rooms={locations.filter((room) => !isReservedRoomName(room.name))}
            buildings={buildings}
            canManage={canManage}
            exportRows={exportRows}
          />
        }
      />

      {params.conflict ? <ConflictModal itemId={params.conflict} /> : null}
      {params.review ? (
        <NeedsReviewModal itemId={params.review} detectionIndex={params.detectionIndex} />
      ) : null}
      {undoIds.length > 0 ? (
        <UndoToast
          itemIds={undoIds}
          itemName={params.undoName ?? 'item'}
          cascadedRecsCount={Number(params.cascaded ?? 0)}
        />
      ) : null}
      {params.proposal ? (
        <ReorderProposalModal
          proposalId={params.proposal}
          canManage={canAdminister(session.role)}
        />
      ) : null}

      {params.add === '1' && (
        <AddItemSheet
          categoryOptions={categoryOptions}
          lockedRoom={
            params.reviewRoom
              ? locations
                  .filter((room) => !isReservedRoomName(room.name))
                  .map((room) => ({ id: room.id, name: room.name }))
                  .find((room) => room.id === params.reviewRoom)
              : undefined
          }
          returnHref={`/inventory/review?reviewPage=${agentReviewPage.page}`}
        />
      )}

      {/* Stock leads, in whichever view the user picked. The attention list used
          to open the page — nineteen Buy rows above your own inventory — which
          made a page called Inventory read as a shopping prompt. It is now only
          a pill here, and the full list opens from it on click (PM-427). */}
      <AutonomousModeCard enabled={autonomousMode?.enabled ?? null} canManage={canManage} />
      <div className="inv-view-bar">
        <InventoryViewToggle view={view} />
        <div className="inv-view-bar-actions">
          {/* The camera queue is its own page; this is Inventory's way in when
              nobody clicked a notification to get there. */}
          {agentReviewPage.total > 0 ? (
            <Link href="/inventory/review" className="inv-review-link">
              <span className="pm-pill is-warn">
                {agentReviewPage.total}
                {agentReviewPage.mayHaveMore ? '+' : ''}
              </span>
              <span>
                camera{' '}
                {agentReviewPage.total === 1 && !agentReviewPage.mayHaveMore ? 'change' : 'changes'}{' '}
                to review
              </span>
            </Link>
          ) : null}
          {!showOverview ? (
            <InventoryAttentionSummary
              rows={attentionRows}
              trackedItems={verdicts.size}
              unconfiguredTargets={unsetParCount}
            />
          ) : null}
        </div>
      </div>

      {showOverview ? (
        <>
          {unassignedNudge}
          <RoomsOverview rollups={buildingRollups} canManage={canManage}>
            {canManage && unsetParCount > 0 ? <SetTargetLevelsButton /> : null}
          </RoomsOverview>
        </>
      ) : (
        <>
          <div className="inv-list-toolbar">
            {activeTab === 'suggestions' ? (
              <span className="pm-pill is-warn">Target level suggestions</span>
            ) : null}
          </div>

          <div style={{ marginBottom: 16 }}>
            <ArgusPageChips prompts={inventoryListPrompts()} />
            <InventoryFilters
              initialQuery={params.q ?? ''}
              totalCount={totalCount}
              categories={categoryOptions}
              hasUncategorized={hasUncategorized}
              activeCategory={activeCategory}
              activeSort={activeSort}
            />
          </div>

          {unassignedNudge}

          {sorted.length === 0 ? (
            <section className="pm-card" style={{ padding: 0 }}>
              <ListHead showLocation={showLocationCol} />
              <div className="inv-list-empty">
                {totalCount === 0
                  ? canManage
                    ? 'No items yet. Use the + menu to add your first item.'
                    : // Staff have no Add item in that menu, so pointing them at it was a dead end.
                      'No items yet. An owner or manager adds the first ones, then you can count them here.'
                  : 'No items match these filters.'}
              </div>
            </section>
          ) : activeTab === 'suggestions' ? (
            <section className="pm-card" style={{ padding: 0 }}>
              <ListHead showLocation={showLocationCol} />
              {sorted.map((row) =>
                row.pendingProposal ? (
                  <SuggestionRow
                    key={row.id}
                    row={row as InventoryRow & { pendingProposal: PendingProposal }}
                  />
                ) : null,
              )}
            </section>
          ) : (
            <InventoryList
              rows={sorted}
              showLocation={showLocationCol}
              locationOptions={locationOptions}
              categoryOptions={categoryOptions}
            />
          )}
        </>
      )}
    </>
  );
}

function buildRoomRows({
  rooms,
  inventory,
  buildings,
  activity,
}: {
  rooms: LocationRow[];
  inventory: InventoryRow[];
  buildings: { id: string; name: string }[];
  activity: LastActivityByRoom;
}): InventoryRoomRow[] {
  const buildingNames = new Map(buildings.map((building) => [building.id, building.name]));
  const inventoryByRoom = new Map<string, InventoryRow[]>();
  for (const row of inventory) {
    if (!row.locationId) continue;
    const roomRows = inventoryByRoom.get(row.locationId) ?? [];
    roomRows.push(row);
    inventoryByRoom.set(row.locationId, roomRows);
  }

  const result = rooms.map((room): InventoryRoomRow => {
    const roomInventory = inventoryByRoom.get(room.id) ?? [];
    let critical = 0;
    let move = 0;
    let low = 0;
    for (const item of roomInventory) {
      const severity = boardSeverity(item.status, item.verdict);
      if (severity === 'crit') critical += 1;
      else if (severity === 'move') move += 1;
      else if (severity === 'low') low += 1;
    }
    const parSet = roomInventory.filter((item) => (item.reorderPoint ?? 0) > 0).length;
    return {
      id: room.id,
      name: room.name,
      buildingId: room.buildingId,
      buildingName: room.buildingId ? (buildingNames.get(room.buildingId) ?? null) : null,
      itemCount: roomInventory.length,
      critCount: critical,
      moveCount: move,
      lowCount: low,
      parSet,
      parTotal: roomInventory.length,
      cameraLive: room.cameraLive,
      cameraLastSeenAt: room.cameraLastSeenAt,
      cameraRetired: room.cameraRetired ?? false,
      lastActivity: activity.byRoom.get(room.id) ?? null,
      lastActivityUnavailable: activity.failedRoomIds.has(room.id),
    };
  });

  return result.sort(compareRoomPriority);
}

function buildBuildingRollups(
  rooms: InventoryRoomRow[],
  buildings: { id: string; name: string }[],
): BuildingRollup[] {
  const byBuilding = new Map<string, InventoryRoomRow[]>();
  for (const room of rooms) {
    const key = room.buildingId ?? '__none';
    const group = byBuilding.get(key) ?? [];
    group.push(room);
    byBuilding.set(key, group);
  }

  const result: BuildingRollup[] = [];
  const emitted = new Set<string>();
  for (const building of buildings) {
    const group = byBuilding.get(building.id) ?? [];
    result.push(toBuildingRollup(building.id, building.name, group));
    emitted.add(building.id);
  }
  for (const [key, group] of byBuilding) {
    if (key === '__none' || emitted.has(key)) continue;
    result.push(toBuildingRollup(key, null, group));
  }
  const unassigned = byBuilding.get('__none');
  if (unassigned?.length) result.push(toBuildingRollup(null, null, unassigned));

  return result.sort(compareBuildingPriority);
}

function toBuildingRollup(
  buildingId: string | null,
  buildingName: string | null,
  rooms: InventoryRoomRow[],
): BuildingRollup {
  return {
    key: buildingId ?? '__none',
    buildingId,
    buildingName,
    rooms,
    critical: rooms.reduce((sum, room) => sum + room.critCount, 0),
    move: rooms.reduce((sum, room) => sum + room.moveCount, 0),
    low: rooms.reduce((sum, room) => sum + room.lowCount, 0),
    items: rooms.reduce((sum, room) => sum + room.itemCount, 0),
    parSet: rooms.reduce((sum, room) => sum + room.parSet, 0),
    parTotal: rooms.reduce((sum, room) => sum + room.parTotal, 0),
  };
}

type InventoryRoomRow = RoomRowData & { buildingId: string | null };

function compareRoomPriority(a: InventoryRoomRow, b: InventoryRoomRow): number {
  return (
    Number(b.critCount > 0) - Number(a.critCount > 0) ||
    Number(b.moveCount > 0) - Number(a.moveCount > 0) ||
    Number(b.lowCount > 0) - Number(a.lowCount > 0) ||
    a.name.localeCompare(b.name)
  );
}

function compareBuildingPriority(a: BuildingRollup, b: BuildingRollup): number {
  return (
    Number(b.critical > 0) - Number(a.critical > 0) ||
    Number(b.move > 0) - Number(a.move > 0) ||
    Number(b.low > 0) - Number(a.low > 0) ||
    (a.buildingName ?? 'Rooms').localeCompare(b.buildingName ?? 'Rooms')
  );
}

function ListHead({ showLocation }: { showLocation: boolean }) {
  return (
    <div className={showLocation ? 'inv-list-head has-loc' : 'inv-list-head'}>
      <div />
      <div>Item</div>
      {showLocation && <div>Location</div>}
      <div>On hand</div>
      <div>Re-order by</div>
      <div>Status</div>
      <div />
    </div>
  );
}

function SuggestionRow({ row }: { row: InventoryRow & { pendingProposal: PendingProposal } }) {
  const burnRate = row.pendingProposal.basis.burnRatePerDay;
  const leadDays = row.pendingProposal.basis.leadDays;
  const basisText =
    burnRate != null && burnRate > 0
      ? `${burnRate.toFixed(2)} units/day × ${leadDays}-day lead + 50% buffer`
      : `${leadDays}-day lead time (no usage history yet)`;

  return (
    <div className="inv-row" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <div className="pm-thumb" style={{ color: 'var(--pm-ink-2)' }}>
        <CategoryIcon id={row.iconKey} size={22} />
      </div>
      <div style={{ flex: 1 }}>
        <Link href={`/inventory/${row.id}`} style={{ fontWeight: 600 }}>
          {row.name}
        </Link>
        <div style={{ fontSize: 12, color: 'var(--pm-ink-3)', marginTop: 2 }}>{basisText}</div>
      </div>
      <div style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>
        {row.reorderPoint != null ? `current: ${row.reorderPoint}` : 'no target level set'}
      </div>
      <div style={{ fontWeight: 700 }}>→ {row.pendingProposal.suggestedValue} units</div>
      <Link
        href={`?tab=suggestions&proposal=${row.pendingProposal.id}`}
        className="pm-btn"
        style={{ fontSize: 13 }}
        prefetch={false}
        scroll={false}
      >
        Review
      </Link>
    </div>
  );
}
