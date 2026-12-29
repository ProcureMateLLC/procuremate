import Link from 'next/link';
import { requireSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { AuditLogView } from '@/components/history/audit-log-view';
import {
  buildChangeRows,
  filterChangeRows,
  groupChangeRows,
  type ItemMeta,
} from '@/lib/history/changes';
import { ChangesFilterBar } from '@/components/history/changes-filter-bar';
import { HistoryTimeline, type TimelineRow } from '@/components/history/history-timeline';
import { changeRowsToCsv } from '@/lib/history/changes-csv';
import { ExportChangesButton } from '@/components/history/export-changes-button';
import { deriveUserName } from '@/components/design/format';
import { getNavStats } from '@/lib/data/nav-stats';
import { loadHubInput } from '@/lib/reports/hub-load';
import { buildReportCards, buildHubSummary } from '@/lib/reports/hub';
import { ReportsHub } from '@/components/reports/reports-hub';
import { PageHeader } from '@/components/design/page-header';
// The shared, unit-tested label map (lib/inventory/timeline.ts) — this page used
// to carry its own identical copy, which is exactly how two surfaces drift.
import { sourceLabel } from '@/lib/inventory/timeline';
import { changeSourceLabel, isAutomaticCameraChange } from '@/lib/cameras/autonomous-mode';
import { loadAutomaticCameraNames } from '@/lib/cameras/automatic-change-load';
import { nowMs } from '@/lib/dates';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { ReportsUpgrade } from '@/components/reports/reports-upgrade';

export const dynamic = 'force-dynamic';

export default async function TimelinePage({
  searchParams,
}: {
  searchParams: Promise<{
    tab?: string;
    category?: string;
    actor?: string;
    source?: string;
    range?: string;
    action?: string;
    item?: string;
    location?: string;
    person?: string;
  }>;
}) {
  const session = await requireSession();
  const params = await searchParams;
  const admin = session.role === 'owner';
  const tab =
    params.tab === 'audit' && admin ? 'audit' : params.tab === 'reports' ? 'reports' : 'changes';

  return (
    <>
      <PageHeader
        title="Activity"
        subtitle="What changed, who changed it, and the reports that show the bigger picture."
        actions={<ActivityTabs tab={tab} admin={admin} />}
      />

      {tab === 'audit' ? (
        <AuditLogView
          organizationId={session.organizationId}
          category={params.category}
          actor={params.actor}
          location={params.location}
        />
      ) : tab === 'reports' ? (
        <ActivityReports
          organizationId={session.organizationId}
          organizationName={session.organizationName}
          canManage={session.role !== 'staff'}
        />
      ) : (
        <ChangesTable
          organizationId={session.organizationId}
          source={params.source}
          range={params.range}
          action={params.action}
          item={params.item}
          location={params.location}
          person={params.person}
        />
      )}
    </>
  );
}

function ActivityTabs({ tab, admin }: { tab: 'changes' | 'reports' | 'audit'; admin: boolean }) {
  return (
    <nav className="buy-tabs" aria-label="Activity views">
      <Link href="/timeline" className={`buy-tab ${tab === 'changes' ? 'is-active' : ''}`}>
        Timeline
      </Link>
      <Link
        href="/timeline?tab=reports"
        className={`buy-tab ${tab === 'reports' ? 'is-active' : ''}`}
      >
        Reports
      </Link>
      {admin ? (
        <Link
          href="/timeline?tab=audit"
          className={`buy-tab ${tab === 'audit' ? 'is-active' : ''}`}
        >
          Admin audit
        </Link>
      ) : null}
    </nav>
  );
}

async function ActivityReports({
  organizationId,
  organizationName,
  canManage,
}: {
  organizationId: string;
  organizationName: string;
  canManage: boolean;
}) {
  const supabase = await createClient();
  if ((await loadBillingPlan(supabase, organizationId)).plan !== 'pro') {
    return <ReportsUpgrade canManage={canManage} />;
  }
  const [nav, input] = await Promise.all([getNavStats(), loadHubInput(supabase, organizationId)]);
  return (
    <ReportsHub
      hasPurchasingEvidence={input.spend.current.coverage.factCount > 0}
      embedded
      orgName={organizationName}
      totalItems={nav.totalItems}
      totalItemsKnown={nav.totalItemsKnown}
      summary={buildHubSummary(input)}
      cards={buildReportCards(input)}
    />
  );
}

const RANGE_DAYS: Record<string, number> = { '7': 7, '30': 30, '90': 90 };
const DISPLAY_LIMIT = 100;

async function ChangesTable({
  organizationId,
  source,
  range,
  action,
  item,
  location,
  person,
}: {
  organizationId: string;
  source?: string;
  range?: string;
  action?: string;
  item?: string;
  location?: string;
  person?: string;
}) {
  const supabase = await createClient();

  // Balances have no stored column, so they're reconstructed from the running
  // deltas (anchor each item's newest change to its on-hand, walk backwards) over
  // the FULL recent set so the math holds even when a filter hides rows. A move is
  // collapsed into ONE row via the transfers event (Location System v2 §3.4).
  const [
    { data: items },
    { data: changes },
    { data: transfers },
    { data: rooms },
    { data: users },
    { data: cameraEvents },
  ] = await Promise.all([
    supabase
      .from('inventory_items')
      .select('id, display_name, quantity_on_hand, room_id')
      .eq('organization_id', organizationId),
    supabase
      .from('inventory_changes')
      .select(
        'id, inventory_item_id, quantity_delta, source, created_at, transfer_id, created_by, notes, camera_event_id, inference_result_id, undo_of_change_id',
      )
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false })
      .limit(300),
    supabase
      .from('transfers')
      .select('id, display_name, quantity, from_room_id, to_room_id, created_at, created_by')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false })
      .limit(300),
    supabase.from('rooms').select('id, name').eq('organization_id', organizationId).order('name'),
    supabase.from('users').select('id, name, email').eq('organization_id', organizationId),
    supabase
      .from('inference_results')
      .select('id, captured_at, source_room_id, summary, thumbnail_url, thumbnail_path')
      .eq('organization_id', organizationId)
      .eq('status', 'approved')
      .eq('summary->>event_type', 'rearranged')
      .order('captured_at', { ascending: false })
      .limit(300),
  ]);

  const onHand = new Map((items ?? []).map((i) => [i.id, i.quantity_on_hand ?? 0]));
  const itemMeta = new Map<string, ItemMeta>(
    (items ?? []).map((i) => [i.id, { name: i.display_name ?? '—', roomId: i.room_id ?? null }]),
  );
  const roomNames = new Map((rooms ?? []).map((r) => [r.id, r.name]));

  // user id → display name (real name, else a friendly name derived from the
  // email) for the "who" chip; and the roster for the Person filter dropdown.
  // A ternary (not ||/??) so an empty-string name still falls back to the email.
  const personName = (u: { name: string | null; email: string }): string => {
    const trimmed = u.name?.trim() ?? '';
    return trimmed.length > 0 ? trimmed : deriveUserName(u.email);
  };
  const actorNames = new Map<string, string>((users ?? []).map((u) => [u.id, personName(u)]));
  const people = (users ?? [])
    .map((u) => ({ id: u.id, name: personName(u) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const allRows = buildChangeRows({
    changes: changes ?? [],
    transfers: transfers ?? [],
    itemMeta,
    roomNames,
    onHand,
    actorNames,
    cameraEvents: (cameraEvents ?? []).map((event) => ({
      id: event.id,
      captured_at: event.captured_at,
      room_id: event.source_room_id,
      detail: cameraDetail(event.summary),
      thumbnail_url: event.thumbnail_url,
      thumbnail_path: event.thumbnail_path,
    })),
  });

  // Distinct sources actually present on stock-change rows. Transfers are NOT a
  // source anymore — they live under the Change filter (PM-155) — so exclude
  // transfer rows and the transfer source enums here. Collapse sources that
  // render to the same label so the filter lists each once.
  const present = Array.from(
    new Set(
      allRows.flatMap((r) =>
        r.kind === 'transfer' || r.source === 'transfer' || r.source === 'internal_transfer'
          ? []
          : [r.source],
      ),
    ),
  ).filter((s): s is string => Boolean(s));
  const sourceByLabel = new Map<string, string>();
  for (const s of present) {
    sourceByLabel.set(sourceLabel(s), s);
  }
  const presentSources = Array.from(sourceByLabel.values());

  const rangeDays = range ? RANGE_DAYS[range] : undefined;
  const cutoff = rangeDays ? nowMs() - rangeDays * 86_400_000 : null;
  // Group a burst of same-item, same-source edits into one "N×" row, then cap.
  const filtered = groupChangeRows(
    filterChangeRows(allRows, {
      source,
      action,
      itemQuery: item,
      roomId: location,
      cutoff,
      actorId: person,
    }),
  ).slice(0, DISPLAY_LIMIT);

  // Evidence for the detail view: the snapshot behind each camera-driven change.
  // Two ledgers, two shapes — an agent inference stores a durable storage path
  // (re-signed on demand), a webcam capture stores a long-lived signed URL.
  //
  // Keyed off the rows actually being rendered, not the 300 that were read:
  // filtering and burst-grouping have already run, so this asks for the fewest
  // ids that can still answer every dialog the page can open.
  const shownChanges = filtered.flatMap((r) => (r.kind === 'change' ? [r] : []));
  const inferenceIds = Array.from(
    new Set(shownChanges.flatMap((r) => (r.inferenceResultId ? [r.inferenceResultId] : []))),
  );
  const cameraEventIds = Array.from(
    new Set(shownChanges.flatMap((r) => (r.cameraEventId ? [r.cameraEventId] : []))),
  );
  const [{ data: changeInferences }, { data: changeCameraEvents }, cameraNameByResult] =
    await Promise.all([
      inferenceIds.length
        ? supabase
            .from('inference_results')
            .select('id, thumbnail_url, thumbnail_path')
            .eq('organization_id', organizationId)
            .in('id', inferenceIds)
        : Promise.resolve({
            data: [] as {
              id: string;
              thumbnail_url: string | null;
              thumbnail_path: string | null;
            }[],
          }),
      cameraEventIds.length
        ? supabase
            .from('camera_events')
            .select('id, snapshot_url')
            .eq('organization_id', organizationId)
            .in('id', cameraEventIds)
        : Promise.resolve({ data: [] as { id: string; snapshot_url: string | null }[] }),
      // An automatic camera change (no person approved it) names the camera that made it.
      loadAutomaticCameraNames(
        supabase,
        organizationId,
        shownChanges.flatMap((c) =>
          isAutomaticCameraChange(c) && c.inferenceResultId ? [c.inferenceResultId] : [],
        ),
      ),
    ]);
  const inferenceThumbs = new Map(
    (changeInferences ?? []).map((r) => [
      r.id,
      { url: r.thumbnail_url ?? null, path: r.thumbnail_path ?? null },
    ]),
  );
  const cameraSnapshots = new Map(
    (changeCameraEvents ?? []).map((r) => [r.id, r.snapshot_url ?? null]),
  );

  const hasFilter =
    Boolean(source) ||
    cutoff !== null ||
    (action !== undefined && action !== 'all') ||
    (item?.trim() ?? '') !== '' ||
    Boolean(location) ||
    Boolean(person);

  // Serialize to the timeline's plain shape (the balance math, transfer collapse
  // and burst grouping already happened above).
  const timelineRows: TimelineRow[] = filtered.map((r) => {
    if (r.kind === 'transfer') {
      return {
        id: r.id,
        kind: 'transfer',
        name: r.name,
        when: r.createdAt,
        quantity: r.quantity,
        fromRoomName: r.fromRoomName,
        toRoomName: r.toRoomName,
        fromRoomId: r.fromRoomId,
        toRoomId: r.toRoomId,
        actorId: r.actorId,
        actorName: r.actorName,
      };
    }
    if (r.kind === 'camera_info') {
      // A rearranged observation IS an inference result, so its own id fetches
      // the snapshot.
      return {
        id: r.id,
        kind: 'camera_info',
        name: r.name,
        detail: r.detail,
        when: r.createdAt,
        source: 'camera',
        sourceLabel: 'Camera',
        roomId: r.roomId,
        roomName: r.roomId ? (roomNames.get(r.roomId) ?? null) : null,
        actorId: null,
        actorName: null,
        snapshot:
          r.thumbnailUrl || r.thumbnailPath
            ? {
                kind: 'inference',
                resultId: r.id,
                initialUrl: r.thumbnailUrl ?? null,
                hasDurablePath: Boolean(r.thumbnailPath),
              }
            : null,
      };
    }
    const inferenceThumb = r.inferenceResultId
      ? (inferenceThumbs.get(r.inferenceResultId) ?? null)
      : null;
    const cameraSnapshot = r.cameraEventId ? (cameraSnapshots.get(r.cameraEventId) ?? null) : null;
    return {
      id: r.id,
      kind: 'change',
      name: r.name,
      when: r.createdAt,
      itemId: r.itemId,
      delta: r.delta,
      before: r.before,
      after: r.after,
      source: r.source,
      sourceLabel: changeSourceLabel(r, cameraNameByResult),
      count: r.count,
      note: r.note ?? null,
      roomId: r.roomId,
      roomName: r.roomId ? (roomNames.get(r.roomId) ?? null) : null,
      actorId: r.actorId,
      actorName: r.actorName,
      undoOfChangeId: r.undoOfChangeId ?? null,
      undone: Boolean(r.undoneByChangeId),
      // Undo is offered on camera entries only (PM-451): the whole point of a
      // silent auto-apply is that a person can cheaply reverse the occasional
      // wrong one. Corrections and already-reversed rows never offer it — the
      // RPC refuses both, so the button would only ever error.
      undoIds:
        r.source === 'camera' && !r.undoneByChangeId && !r.undoOfChangeId
          ? (r.rawChangeIds ?? [r.id])
          : null,
      snapshot: r.inferenceResultId
        ? {
            kind: 'inference',
            resultId: r.inferenceResultId,
            initialUrl: inferenceThumb?.url ?? null,
            hasDurablePath: Boolean(inferenceThumb?.path),
          }
        : cameraSnapshot
          ? { kind: 'camera_event', url: cameraSnapshot }
          : null,
    };
  });

  // The active filters, forwarded to the timeline so a person/room drill-down
  // link keeps the range/source/etc. already in effect.
  const currentFilter: Record<string, string> = {};
  if (source) currentFilter.source = source;
  if (range && range !== 'all') currentFilter.range = range;
  if (action && action !== 'all') currentFilter.action = action;
  if (item?.trim()) currentFilter.item = item.trim();
  if (location) currentFilter.location = location;
  if (person) currentFilter.person = person;

  return (
    <>
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <ChangesFilterBar
            current={{
              source,
              range: range ?? 'all',
              action: action ?? 'all',
              item: item ?? '',
              location: location ?? '',
              person: person ?? '',
            }}
            sources={presentSources.map((s) => ({ id: s, label: sourceLabel(s) }))}
            rooms={(rooms ?? []).map((r) => ({ id: r.id, name: r.name }))}
            people={people}
          />
        </div>
        {/* Exports the rows built above — already filtered and grouped — so the
            file can never disagree with what is on screen. */}
        <ExportChangesButton records={changeRowsToCsv(filtered, roomNames)} />
      </div>

      {filtered.length === 0 ? (
        <div
          className="pm-scard"
          style={{ padding: '40px 20px', textAlign: 'center', color: 'var(--pm-ink-2)' }}
        >
          {hasFilter
            ? 'No timeline events match these filters. Try clearing them above.'
            : 'Nothing happened yet. Adds, moves, deliveries, and camera events will appear here.'}
        </div>
      ) : (
        <HistoryTimeline rows={timelineRows} currentFilter={currentFilter} />
      )}
      <div style={{ textAlign: 'right', marginTop: 14, fontSize: 12, color: 'var(--pm-ink-3)' }}>
        This is your full activity log.
      </div>
    </>
  );
}

function cameraDetail(summary: unknown): string {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    return 'Items moved within the camera view. Inventory counts did not change.';
  }
  const displayText = (summary as Record<string, unknown>).display_text;
  return typeof displayText === 'string' && displayText.trim()
    ? displayText.trim()
    : 'Items moved within the camera view. Inventory counts did not change.';
}
