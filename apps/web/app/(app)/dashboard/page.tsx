import Link from 'next/link';
import { headers } from 'next/headers';
import { cameraReadSnapshot } from '@/lib/cameras/read-snapshot';
import { Camera } from 'lucide-react';
import { logger } from '@/lib/logger';
import { requireSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { loadViewerName } from '@/lib/auth/viewer-name';
import { nowMs } from '@/lib/dates';
import { listBuildings } from '@/lib/locations/building-reads';
import { listLocations } from '@/lib/locations/reads';
import { groupRoomsForPicker } from '@/lib/locations/qr-picker';
import { loadBuyBoard } from '@/lib/buy/board-load';
import { loadProductRoomRecords } from '@/lib/buy/reorder-board-load';
import { buildReorderBoard, summarizeReorderBoard } from '@/lib/buy/reorder-board';
import { getOptimizationMode } from '@/lib/recommendations/reads';
import { OPEN_STATUSES } from '@/lib/requests/hub-run-load';
import { restockAccessForSession } from '@/lib/buy/restock-preview-access';
import { cameraAgentServerPolicy } from '@/lib/camera/server-availability';
import { cameraAccessForSession } from '@/lib/camera/preview-access';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';
import { loadCameraHub } from '@/lib/cameras/camera-hub-load';
import { homeCameraRowIsWide, homeCameraViews } from '@/lib/cameras/home-camera-grid';
import { buildStockResume } from '@/lib/onboarding/stock-resume';
import { CameraInventoryRefresh } from '@/components/camera/camera-inventory-refresh';
import { CameraPlanCallout } from '@/components/camera/camera-plan-callout';
import { GettingStarted } from '@/components/design/getting-started';
import { getNavStats } from '@/lib/data/nav-stats';
import { QuickActions } from './quick-actions';
import { QrLauncher } from './qr-launcher';
import { HomeFrame } from './home-frame';
import { HomeHero } from './home-hero';
import { greetingPhase, hourInTimeZone, type GreetingPhase } from './greeting';
import { criticalKpi } from './critical-kpi';
import { StockResumeCard } from './stock-resume-card';
import { dashboardSubtitle } from './subtitle';
import { SetTargetLevelsButton } from '@/components/inventory/set-target-levels-dialog';
import { CameraMonitoringHub } from '../camera/_components/camera-monitoring-hub';

export const dynamic = 'force-dynamic';

export default async function DashboardPage(props: { searchParams: Promise<{ qr?: string }> }) {
  const session = await requireSession();
  const params = await props.searchParams;
  const supabase = await createClient();
  const orgId = session.organizationId;
  const canManageCameras = canAdminister(session.role);
  // Card 1 ("Purchases to approve") is the Restock board on the home screen, so
  // it follows the same verdict /buy does rather than advertising a destination
  // that would refuse the click.
  const restockEnabled = await restockAccessForSession();

  // loadBuyBoard needs the org's optimization mode, and card 1 is the only
  // reader of either — so a gated session skips both rather than paying for
  // priced recommendations it will not render. Everything else is independent,
  // so fetch the mode first and then fan the rest out in parallel.
  const mode = restockEnabled ? await getOptimizationMode(supabase, orgId) : null;
  const [
    records,
    board,
    rooms,
    buildings,
    openReqRes,
    cameraHub,
    nav,
    helperSetupEnabled,
    cameraPlan,
    untargetedRes,
    viewerName,
    serverPhase,
  ] = await Promise.all([
    // Every active item's room and target, read once: the reorder board below,
    // the rooms still to stock and whether any target exists all come from it.
    loadProductRoomRecords(supabase, orgId),
    mode === null ? Promise.resolve(null) : loadBuyBoard(supabase, orgId, mode),
    listLocations(supabase, orgId),
    listBuildings(supabase, orgId),
    // Open stock requests — same OPEN_STATUSES set the requests hub uses, so the
    // Home count and that page never disagree about what's still open.
    supabase
      .from('stock_requests')
      .select('room_id')
      .eq('organization_id', orgId)
      .in('status', OPEN_STATUSES),
    // Camera review and the status hub are live for everyone; only Helper
    // install/pairing is gated. The one hub model feeds live views and status.
    loadCameraHub(
      supabase,
      orgId,
      cameraAgentServerPolicy.minimumVersion,
      cameraAgentServerPolicy.hostedInferenceFor(session.organizationId),
    ),
    // The ONE tracked-item count in the app (Reports/Activity reads the same
    // one) — never fork a second "is this org empty" query. `cache()`-wrapped,
    // so this costs no extra round trip even though Home is its first caller
    // in this render.
    getNavStats(),
    cameraAccessForSession(),
    loadCameraPlanAccess(supabase, orgId),
    // Live items with no target: nothing without one can ever read as low, so with
    // nothing flagged this count is Home's next step (see dashboardSubtitle). The
    // oldest one is where staff are sent to set a target.
    supabase
      .from('inventory_items')
      .select('id', { count: 'exact' })
      .eq('organization_id', orgId)
      .is('removed_at', null)
      .or('reorder_point.is.null,reorder_point.lte.0')
      .order('created_at', { ascending: true })
      .limit(1),
    // Cached per request: the shell already asked for it, so this is no new read.
    loadViewerName(session.userId, orgId, session.email),
    requestGreetingPhase(),
  ]);
  const firstName = viewerName.split(' ')[0] ?? '';

  if (openReqRes.error)
    logger.error('dashboard: open stock_requests query failed', {
      message: openReqRes.error.message,
    });

  // ── The summary line and every KPI number derive from the SAME
  // engine output the Buy board trusts, so Home can never claim a number the
  // action surfaces would contradict. ──────────────────────────────────────
  const reorder = buildReorderBoard(records);
  const summary = summarizeReorderBoard(reorder, null);
  const attention = summary.attention;
  // Nothing needing attention and nothing tracked are different facts — an
  // untracked org must not read as a fully stocked one. See dashboardSubtitle.
  // A failed count (totalItemsKnown === false) must NOT be read as "empty" —
  // that direction of error tells a real facility it has no inventory.
  const trackedItems = nav.totalItems;
  const trackedItemsKnown = nav.totalItemsKnown;

  if (untargetedRes.error)
    logger.error('dashboard: untargeted item count failed', {
      message: untargetedRes.error.message,
    });
  // A failed count reads as 0, which only falls back to the plain line.
  const untargetedItems = untargetedRes.error ? 0 : (untargetedRes.count ?? 0);
  const canSetTargets = canAdminister(session.role);
  const subtitle = dashboardSubtitle({
    trackedItems,
    trackedItemsKnown,
    attention,
    rooms: summary.rooms,
    untargetedItems,
    canSetTargets,
  });
  const showSetTargets = attention === 0 && untargetedItems > 0 && canSetTargets;
  const firstUntargetedId = untargetedRes.error ? null : (untargetedRes.data?.[0]?.id ?? null);
  const staffTargetHref =
    attention === 0 && untargetedItems > 0 && !canSetTargets && firstUntargetedId
      ? `/inventory/${firstUntargetedId}/edit`
      : null;

  // Card 1 — Purchases to approve: priced savings recs ready to act on, with the
  // typical per-unit saving as the sub. Same cards the Buy board renders.
  const pricedCards = board
    ? board.cards.filter((c) => c.state === 'savings' && c.recId !== null)
    : [];
  const toApprove = pricedCards.length;
  const perUnitSaves: number[] = [];
  for (const c of pricedCards) {
    const rec = board?.recsById.get(c.recId!);
    if (rec?.current_unit_price != null && rec.current_unit_price > rec.suggested_unit_price) {
      perUnitSaves.push(rec.current_unit_price - rec.suggested_unit_price);
    }
  }
  const savingCount = perUnitSaves.length;
  const avgSave = savingCount ? perUnitSaves.reduce((a, b) => a + b, 0) / savingCount : 0;
  const approveSub =
    savingCount > 0
      ? `Save $${avgSave.toFixed(2)}/unit across ${savingCount}`
      : toApprove > 0
        ? 'Cheaper vendors ready to review'
        : 'Nothing to approve right now';

  // Card 2 — Critical: distinct products the facility is net short on (must buy).
  // The exact figure Inventory's "Critical" stat shows. Without any target there is
  // nothing to be short of, so it says that instead of "Nothing critical".
  const criticalCount = summary.buy;
  const critical = criticalKpi({
    criticalCount,
    restockEnabled,
    trackedRows: records.length,
    rowsWithTarget: records.filter((r) => r.parExplicit).length,
  });

  // Card 3 — Internal moves: products whose building has enough stock overall,
  // but whose rooms need rebalancing. This is the exact Move count already
  // computed by the shared reorder summary, not a second dashboard-only rule.
  const moveCount = summary.move;

  // Card 4 — Open requests: still-open stock requests, subtitled by the rooms
  // they came from.
  const openReqRows = (openReqRes.data ?? []) as { room_id: string }[];
  const openRequests = openReqRows.length;
  const roomNameById = new Map(rooms.map((r) => [r.id, r.name] as const));
  const reqRoomNames = [
    ...new Set(
      openReqRows.map((r) => roomNameById.get(r.room_id)).filter((n): n is string => Boolean(n)),
    ),
  ];
  const requestsSub =
    openRequests === 0
      ? 'No open requests'
      : reqRoomNames.slice(0, 2).join(' · ') +
        (reqRoomNames.length > 2 ? ` · +${reqRoomNames.length - 2}` : '');

  // Buildings → their real rooms, for the dashboard QR launcher (Unassigned dropped).
  const qrBuildings = groupRoomsForPicker(
    rooms.map((r) => ({ id: r.id, name: r.name, buildingId: r.buildingId })),
    buildings.map((b) => ({ id: b.id, name: b.name })),
  );
  // Mark this completed server read so reconnect waits for a fresh RSC payload.
  const snapshotAt = cameraReadSnapshot();
  // Five or more live tiles (or three) are laid out in threes, which needs more than
  // Home's 780px column; the frame lets the camera row alone widen (PM-643).
  const wideCameras = homeCameraRowIsWide({
    cameras: cameraHub.cameras,
    monitoringBlocked: !cameraPlan.allowed,
  });

  // Rooms with no items yet, so a room skipped during setup is easy to find again
  // (PM-639). Only for people who can add items, the same line the room page draws.
  const stockResume = canAdminister(session.role)
    ? buildStockResume({
        rooms,
        buildings,
        stockedRoomIds: new Set(records.map((r) => r.roomId)),
        cameraRoomIds: new Set(
          homeCameraViews(cameraHub.cameras).flatMap((camera) =>
            camera.room ? [camera.room.id] : [],
          ),
        ),
      })
    : null;
  // Nothing tracked is a known zero, not a failed count: hide figures nothing has
  // measured (PM-642). An unknown count keeps the cards, as before.
  const nothingTracked = trackedItemsKnown && trackedItems === 0;
  const openRequestsCard = (
    <Kpi
      href="/requests"
      value={openRequests}
      tone="default"
      title="Open requests"
      sub={requestsSub}
    />
  );
  // Camera changes waiting for a person are the day's lead job whenever they
  // exist, so they lead "Needs you today" across the full row. Leaving them out
  // let Home read 0 · 0 · 0 · 0 while dozens of changes waited. Everyone who can
  // open Review (staff included) sees it; the count is the hub's own.
  const pendingReviews = cameraHub.totalPendingReviews;
  const reviewCard =
    pendingReviews > 0 ? (
      <Kpi
        lead
        href="/inventory/review"
        value={pendingReviews}
        tone="teal"
        title={pendingReviews === 1 ? 'Camera change to review' : 'Camera changes to review'}
        sub="Oldest first · counts wait until you confirm"
      />
    ) : null;

  return (
    <HomeFrame wideCameras={wideCameras}>
      {cameraHub.cameras.length > 0 ||
      cameraHub.totalPendingReviews > 0 ||
      cameraHub.helpers.length > 0 ? (
        <CameraInventoryRefresh snapshotAt={snapshotAt} />
      ) : null}
      {/* ── 1. Hero: greeting + camera overview + Argus ─────────────────── */}
      <HomeHero
        firstName={firstName}
        serverPhase={serverPhase}
        subtitle={subtitle}
        subtitleAction={
          showSetTargets ? (
            <SetTargetLevelsButton label="Set targets" />
          ) : staffTargetHref ? (
            <Link href={staffTargetHref} className="pm-btn is-sm is-primary">
              Set a target
            </Link>
          ) : null
        }
        cameraSection={
          <section
            id="cameras"
            className="cam-page pm-home-cameras"
            aria-label="Room cameras"
            data-tour="home-cameras"
          >
            <header className="cam-page-header">
              <Link href="/settings/cameras" className="pm-btn is-ghost pm-home-camera-settings">
                <Camera size={16} aria-hidden="true" /> Cameras
              </Link>
            </header>
            {!cameraPlan.allowed ? (
              <CameraPlanCallout overCapacity={cameraPlan.capacity > 0} />
            ) : null}
            <CameraMonitoringHub
              presentation="home"
              organizationId={orgId}
              organizationName={session.organizationName}
              hub={cameraHub}
              canManage={canManageCameras}
              helperSetupEnabled={helperSetupEnabled}
              monitoringBlocked={!cameraPlan.allowed}
            />
          </section>
        }
      />

      {/* Where to pick setup back up: the rooms still to stock, or, with no room
          to point at (or no permission to add), the generic first-item card. */}
      {stockResume && stockResume.rows.length > 0 ? (
        <StockResumeCard resume={stockResume} />
      ) : nothingTracked ? (
        <GettingStarted
          icon="box"
          title="Add your first items"
          description="ProcureMate has nothing to watch yet. Add what's on your shelves so counts and camera changes have something to match."
          actions={[
            { label: 'Add your first item', href: '/inventory/new', primary: true, icon: 'plus' },
          ]}
        />
      ) : null}

      {/* ── 2. Needs you today: four KPI cards, each a link to its fix ──── */}
      {nothingTracked ? (
        // Requests need no tracked items (a room-QR guest can ask in free text), so
        // a real count still shows on an otherwise empty Home.
        openRequests > 0 || reviewCard ? (
          <>
            <div className="pm-seclab is-eyebrow">
              <h2>Needs you today</h2>
            </div>
            <div className="pm-kpi-grid is-three">
              {reviewCard}
              {openRequests > 0 ? openRequestsCard : null}
            </div>
          </>
        ) : null
      ) : (
        <>
          <div className="pm-seclab is-eyebrow">
            <h2>Needs you today</h2>
            {restockEnabled ? (
              <Link className="pm-teal-link" href="/buy">
                Review all →
              </Link>
            ) : null}
          </div>
          <div className={`pm-kpi-grid ${restockEnabled ? 'is-four' : 'is-three'}`}>
            {reviewCard}
            {/* Withheld rather than disabled: "purchases to approve" is a board
                concept end to end — a gated user has nowhere to approve them, and a
                count they can't act on is a problem shown without its next step. */}
            {restockEnabled ? (
              <Kpi
                href="/buy"
                value={toApprove}
                tone="warn"
                title="Purchases to approve"
                sub={approveSub}
              />
            ) : null}
            <Kpi
              href={critical.href}
              value={criticalCount}
              tone={criticalCount > 0 ? 'err' : 'default'}
              title="Critical — restock now"
              sub={critical.sub}
            />
            <Kpi
              // The Move board is the canonical action surface. While Restock is
              // gated, Inventory's low-stock list remains actionable and shows the
              // same violet Move verdicts instead of sending the user to a dead end.
              href={restockEnabled ? '/buy?tab=move' : '/inventory?tab=low'}
              value={moveCount}
              tone="violet"
              title="Move instead of buy"
              sub="Already in stock elsewhere"
            />
            {openRequestsCard}
          </div>

          <div className="pm-home-report-link">
            <Link className="pm-teal-link" href="/timeline?tab=reports">
              View weekly Activity report →
            </Link>
          </div>
        </>
      )}

      {canManageCameras ? (
        <div className="pm-home-report-link">
          <Link className="pm-teal-link" href="/pilot">
            View pilot activity →
          </Link>
        </div>
      ) : null}

      {/* ── 3. Quick actions ─────────────────────────────────────────────── */}
      <div className="pm-home-actions">
        <QrLauncher buildings={qrBuildings} initialOpen={params.qr === '1'} />
        <QuickActions />
      </div>
    </HomeFrame>
  );
}

/* A single "Needs you today" card: a big count, a title, a sub, and a chevron,
 * with the whole card linking to the surface that resolves it. `tone` colors the
 * number — warn (amber) for money to review, err (red) for a live shortage. */
function Kpi({
  href,
  value,
  tone,
  title,
  sub,
  lead = false,
}: {
  href: string;
  value: number;
  tone: 'default' | 'warn' | 'err' | 'violet' | 'teal';
  title: string;
  sub: string;
  /** Spans the whole row above the other cards, number beside its title. */
  lead?: boolean;
}) {
  const toneClass =
    tone === 'warn'
      ? 'is-warn'
      : tone === 'err'
        ? 'is-err'
        : tone === 'violet'
          ? 'is-violet'
          : tone === 'teal'
            ? 'is-teal'
            : '';
  return (
    <Link href={href} className={lead ? 'pm-kpi is-lead' : 'pm-kpi'}>
      <span className={`pm-kpi-num ${toneClass}`}>{value}</span>
      <span className="pm-kpi-title">{title}</span>
      <span className="pm-kpi-sub">{sub}</span>
      <span className="pm-kpi-chev" aria-hidden>
        ›
      </span>
    </Link>
  );
}

/**
 * The server's first guess at the reader's time of day, from the time zone
 * Vercel resolves for the request's IP. The browser corrects it on hydration,
 * so a missing or wrong guess costs one word, never the wrong greeting.
 */
async function requestGreetingPhase(): Promise<GreetingPhase | null> {
  try {
    const hour = hourInTimeZone(new Date(nowMs()), (await headers()).get('x-vercel-ip-timezone'));
    return hour === null ? null : greetingPhase(hour);
  } catch {
    // No request scope (tests, static generation): let the browser decide.
    return null;
  }
}
