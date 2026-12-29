'use client';

/**
 * Room detail page. Camera footage on top, then a white inventory table where
 * counts are shown and par levels are edited inline. Rename / move-building /
 * delete live behind the grey pencil next to the room name; connecting a camera
 * is the aqua action in the top-right.
 *
 * Endpoints (unchanged):
 *   rename   → PATCH  /api/locations/{id}     { name }
 *   building → PATCH  /api/locations/{id}     { building_id }
 *   delete   → DELETE /api/locations/{id}
 *   par      → PATCH  /api/inventory/bulk { action:'set_reorder_points', pairs }
 *              (one room-level save for all staged par edits — PM-176)
 */

import { useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { useToast } from '@/components/ui/toast';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { SnapShelfModal } from '@/components/inventory/snap-shelf-modal';
import { CameraLiveView } from '@/components/camera/camera-live-view';
import { CameraLiveActivityProvider } from '@/components/camera/camera-live-activity';
import {
  BROWSER_CAMERA_RETIRED_REASON,
  isBrowserCameraConnectionType,
} from '@/lib/cameras/connection-type';
import { RoomQrCard } from '@/components/locations/room-qr-card';
import { InventoryList, type InventoryListRow } from '@/components/inventory/inventory-list';
import { StockDiscrepancyPill } from '@/components/inventory/stock-discrepancy-pill';
import { ArgusPageChips } from '@/components/chat/argus-page-chips';
import { roomPagePrompts } from '@/lib/chat/page-prompts';
import { ViewOnlyNote } from '@/components/locations/view-only-note';
import { RoomActivityFeed } from '@/components/locations/room-activity-feed';
import { StatBento, type BentoStat } from '@/components/design/stat-bento';
import { PageHeader } from '@/components/design/page-header';
import { BackLink } from '@/components/design/back-link';
import { toTitleCase } from '@/lib/text/title-case';
import { timeAgo } from '@/lib/utils/format';
import type { ItemVerdict } from '@/lib/inventory/reorder-engine';
import type { StockDiscrepancyView } from '@/lib/inventory/stock-discrepancies';
import type { RoomActivityEntry } from '@/lib/locations/activity-load';

interface RoomItem {
  id: string;
  name: string;
  quantity: number;
  par: number;
  /** Raw reorder_point (null/0 = no par set) — drives the par-coverage stat. */
  reorderPoint: number | null;
  /** Buy-board-aligned action for a below-par item: purchase vs internal move. */
  verdict: ItemVerdict;
  /** PM-621: "Count may be off" or a corrected recount, beside the verdict. */
  discrepancy?: StockDiscrepancyView | null;
}

interface Props {
  organizationId: string;
  room: {
    id: string;
    name: string;
    buildingId: string | null;
    buildingName: string | null;
    isReserved: boolean;
  };
  canManage: boolean;
  buildings: { id: string; name: string }[];
  items: RoomItem[];
  /** Enriched rows for the rich inventory list (default, read-only view). */
  listRows: InventoryListRow[];
  locationOptions: { id: string; name: string }[];
  /** Org-wide custom categories, so the room's picker offers ones coined elsewhere. */
  categoryOptions: string[];
  cameras: {
    id: string;
    label: string;
    connectionType: string;
    /** The camera row says paused; the tile must not wait for the activity feed. */
    paused: boolean;
    clipConsentNeeded: boolean;
    snapshotUrl: string | null;
  }[];
  /** Recent stock changes for this room's items (newest first) — the feed. */
  activity: RoomActivityEntry[];
  /** True when the activity read failed, so the feed/stat show "unavailable". */
  activityUnavailable?: boolean;
  initialAction?: 'count' | 'snap' | null;
}

export function RoomDetail({
  organizationId,
  room,
  canManage,
  buildings,
  items,
  listRows,
  locationOptions,
  categoryOptions,
  cameras,
  activity,
  activityUnavailable,
  initialAction = null,
}: Props) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const activeView = searchParams.get('view') === 'activity' ? 'activity' : 'inventory';

  function changeView(value: string): void {
    const url = new URL(window.location.href);
    if (value === 'inventory') url.searchParams.delete('view');
    else url.searchParams.set('view', 'activity');
    window.history.replaceState(null, '', url);
  }
  const toast = useToast();
  const confirm = useConfirm();
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState(room.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  // Inventory-first: the table is open by default (the room's daily job is counts
  // + par). Par editing is its own toggle (PM-186), independent of the room-details
  // pencil; in that mode each row also gets a delete action.
  const [invOpen, setInvOpen] = useState(true);
  const [editInventory, setEditInventory] = useState(initialAction === 'count');
  // Par edits are staged per row (keyed by item id) and committed together with
  // one "Save par levels" button (PM-176), instead of a PATCH per cell on blur.
  const [parDrafts, setParDrafts] = useState<Record<string, string>>({});
  const [savingPars, setSavingPars] = useState(false);
  // "Upload images" → shelf-photo detection scoped to this room.
  const [snapFiles, setSnapFiles] = useState<File[] | null>(null);
  const [snapOpen, setSnapOpen] = useState(initialAction === 'snap');
  // Printable supply-room QR code (admins only — owner or manager; real rooms only).
  const [qrOpen, setQrOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function request(input: RequestInfo, init: RequestInit): Promise<boolean> {
    try {
      const res = await fetch(input, init);
      if (!res.ok && res.status !== 204) {
        const body = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
        setError(body?.error?.message ?? 'Something went wrong. Please try again.');
        return false;
      }
      setError(null);
      router.refresh();
      return true;
    } catch {
      setError('Check your connection and try again.');
      return false;
    }
  }

  // Valid, changed par drafts as {id, reorder_point} pairs. A draft only counts
  // when it's a non-empty, non-negative integer that differs from the saved par.
  const parEdits = items.flatMap((it) => {
    const draft = parDrafts[it.id];
    if (draft === undefined) return [];
    const t = draft.trim();
    if (t === '') return [];
    const n = Number(t);
    if (!Number.isInteger(n) || n < 0 || n === it.par) return [];
    return [{ id: it.id, reorder_point: n }];
  });

  async function saveParLevels(): Promise<void> {
    if (savingPars || parEdits.length === 0) return;
    setSavingPars(true);
    const ok = await request('/api/inventory/bulk', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'set_reorder_points', pairs: parEdits }),
    });
    setSavingPars(false);
    if (ok) {
      const n = parEdits.length;
      setParDrafts({});
      toast.success('Target levels saved', `${n} item${n === 1 ? '' : 's'} updated.`);
    }
  }

  // Rename in place (commits on blur / Enter while in edit mode). Names are
  // title-cased to match how the server stores them, and the draft is updated so
  // the field reflects the normalized name immediately.
  async function rename(): Promise<void> {
    const next = toTitleCase(draftName);
    if (busy || !next || next === room.name) return;
    setDraftName(next);
    setBusy(true);
    const ok = await request(`/api/locations/${room.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: next }),
    });
    setBusy(false);
    if (ok) toast.success('Room renamed');
  }

  // Move building from the inline dropdown (commits on change).
  async function moveToBuilding(buildingId: string): Promise<void> {
    if (busy || buildingId === room.buildingId) return;
    setBusy(true);
    const ok = await request(`/api/locations/${room.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ building_id: buildingId }),
    });
    setBusy(false);
    if (ok) toast.success('Room moved');
  }

  async function remove(): Promise<void> {
    if (busy) return;
    const okConfirm = await confirm({
      title: `Delete "${room.name}"?`,
      description:
        items.length > 0
          ? `Its ${items.length} ${items.length === 1 ? 'item moves' : 'items move'} to Unassigned.`
          : 'This cannot be undone.',
      confirmLabel: 'Delete',
      destructive: true,
    });
    if (!okConfirm) return;
    setBusy(true);
    const ok = await request(`/api/locations/${room.id}`, { method: 'DELETE' });
    setBusy(false);
    if (ok) {
      toast.success(`Deleted "${room.name}"`);
      router.push('/inventory');
    }
  }

  // Remove a single item from the room (soft delete). Surfaced as a trash action
  // on each row while inventory editing is on.
  async function deleteItem(item: RoomItem): Promise<void> {
    if (busy) return;
    const okConfirm = await confirm({
      title: `Delete "${item.name}"?`,
      description: 'This removes the item from your inventory. You can add it back later.',
      confirmLabel: 'Delete',
      destructive: true,
    });
    if (!okConfirm) return;
    setBusy(true);
    const ok = await request(`/api/inventory/${item.id}`, { method: 'DELETE' });
    setBusy(false);
    if (ok) toast.success(`Deleted "${item.name}"`);
  }

  const canEdit = canManage && !room.isReserved;

  // Low-stock rollup for the page-top summary (PM-177): out = zero on hand,
  // low = at or below par (but not zero). Drives the summary pills and the
  // per-row urgency treatment below.
  const outItems = items.filter((it) => it.quantity === 0);
  const lowItems = items.filter((it) => it.quantity > 0 && it.par > 0 && it.quantity <= it.par);
  // Below-par items split by the Buy-board verdict: a 'move' is coverable by a
  // surplus room in the same facility (no purchase), a 'restock' must be bought.
  const belowPar = [...outItems, ...lowItems];
  const moveCount = belowPar.filter((it) => it.verdict === 'move').length;
  const restockCount = belowPar.filter((it) => it.verdict === 'restock').length;

  // Par coverage (how many items actually have a par set) and the last person to
  // touch the room — the stat header's accountability + "set the limits" signals.
  const parSet = items.filter((it) => it.reorderPoint != null && it.reorderPoint > 0).length;
  const lastActivity = activity[0] ?? null;
  const statBento: BentoStat[] = [
    { label: 'Par set', value: `${parSet}/${items.length}`, tone: 'aqua' },
    { label: 'Out', value: outItems.length, tone: outItems.length > 0 ? 'err' : 'default' },
    { label: 'Low', value: lowItems.length, tone: lowItems.length > 0 ? 'warn' : 'default' },
    { label: 'To move', value: moveCount },
    {
      label: 'Last activity',
      text: true,
      value: activityUnavailable
        ? 'Unavailable'
        : lastActivity
          ? `${lastActivity.actorName ?? 'Someone'} · ${timeAgo(lastActivity.at)}`
          : '—',
    },
  ];

  return (
    <>
      {/* Hidden picker + detection modal for "Upload images", scoped to this room. */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const picked = e.target.files ? Array.from(e.target.files) : [];
          // Reset the value so re-picking the same photo(s) re-fires onChange —
          // iOS names every camera shot "image.jpg", so a retake would otherwise
          // read as "no change" and be silently dropped.
          e.target.value = '';
          if (picked.length === 0) return;
          setSnapFiles(picked);
          setSnapOpen(true);
        }}
      />
      <SnapShelfModal
        open={snapOpen}
        initialFiles={snapFiles}
        defaultLocationId={room.id}
        onClose={() => {
          setSnapOpen(false);
          setSnapFiles(null);
        }}
      />

      <PageHeader
        back={<BackLink href="/inventory" label="Inventory" />}
        title={
          editing ? (
            <input
              className="room-name-edit"
              aria-label="Room name"
              value={draftName}
              size={Math.max(draftName.length + 1, 8)}
              maxLength={120}
              disabled={busy}
              autoFocus
              onChange={(e) => setDraftName(e.target.value)}
              onBlur={() => void rename()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
            />
          ) : (
            room.name
          )
        }
        titleAccessory={
          canEdit ? (
            <>
              <button
                type="button"
                className="pm-room-edit"
                aria-label={editing ? 'Done editing' : `Edit ${room.name}`}
                aria-pressed={editing}
                style={editing ? { color: 'var(--pm-teal)' } : undefined}
                onClick={() => setEditing((v) => !v)}
              >
                <PencilIcon />
              </button>
              {editing && (
                <button
                  type="button"
                  className="loc-delete-link"
                  style={{ marginLeft: 4 }}
                  disabled={busy}
                  onClick={() => void remove()}
                >
                  Delete room
                </button>
              )}
            </>
          ) : null
        }
        subtitle={
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {editing && buildings.length > 0 ? (
              <select
                className="room-building-select"
                value={room.buildingId ?? ''}
                disabled={busy}
                onChange={(e) => {
                  if (e.target.value) void moveToBuilding(e.target.value);
                }}
              >
                {buildings.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            ) : room.buildingName ? (
              <span>{room.buildingName}</span>
            ) : null}
            {((editing && buildings.length > 0) || room.buildingName) && <span aria-hidden>·</span>}
            <span>
              {items.length} {items.length === 1 ? 'item' : 'items'}
            </span>
          </span>
        }
        actions={
          canEdit || cameras.length > 0 ? (
            <>
              {cameras.length > 0 && (
                <a href="#room-cameras" className="pm-btn">
                  <CameraGlyph /> View cameras
                </a>
              )}
              {canEdit && (
                <button type="button" className="pm-btn" onClick={() => setQrOpen(true)}>
                  Print QR
                </button>
              )}
              {canEdit && cameras.length > 0 && (
                <Link
                  href={`/camera/connect?room=${room.id}&roomName=${encodeURIComponent(room.name)}`}
                  className="pm-btn is-aqua"
                >
                  <CameraGlyph /> Add camera
                </Link>
              )}
            </>
          ) : null
        }
      />

      {!canManage && !room.isReserved && (
        <div style={{ marginBottom: 16 }}>
          <ViewOnlyNote scope="room" />
        </div>
      )}

      {/* Room-scoped questions. items-in-location, rebalance-check and
          timeline-activity all fuzzy-match a room name, so the name is enough —
          and on a miss they return the available rooms for Argus to relay.
          Withheld on the reserved Unassigned/Receiving rooms, which are holding
          areas rather than places you reason about. */}
      {!room.isReserved && <ArgusPageChips prompts={roomPagePrompts(room.name)} />}

      {canEdit && (
        <RoomQrCard
          roomId={room.id}
          roomName={room.name}
          open={qrOpen}
          onClose={() => setQrOpen(false)}
        />
      )}

      {error && (
        <div className="ai-error" style={{ marginBottom: 16 }}>
          {error}
        </div>
      )}

      {/* Stat header (PM-177 successor) — par coverage + out/low/move + who last
          touched the room, the first thing the user sees. */}
      {items.length > 0 && (
        <div style={{ marginBottom: 16 }}>
          <StatBento stats={statBento} />
          {(outItems.length > 0 || lowItems.length > 0) && (
            <div style={{ fontSize: 12.5, color: 'var(--pm-ink-3)', marginTop: 8 }}>
              {moveCount > 0 && restockCount === 0
                ? 'Move from another room — no purchase needed.'
                : moveCount > 0
                  ? 'Restock or move from another room.'
                  : 'Needs restocking.'}
            </div>
          )}
        </div>
      )}

      <CameraLiveActivityProvider
        organizationId={organizationId}
        cameraIds={cameras
          .filter((camera) => !isBrowserCameraConnectionType(camera.connectionType))
          .map((camera) => camera.id)}
      >
        <div
          className="room-camera-stage"
          id="room-cameras"
          tabIndex={-1}
          aria-label="Room cameras"
        >
          {cameras.length > 1 && (
            <div className="room-camera-note">
              <p className="cam-section-copy">
                Changes from these cameras need review before stock counts update.
              </p>
              {canManage && (
                <Link href="/inventory/review" className="pm-teal-link">
                  Review changes
                </Link>
              )}
            </div>
          )}
          {cameras.map((camera) =>
            !isBrowserCameraConnectionType(camera.connectionType) ? (
              <CameraLiveView
                key={camera.id}
                cameraId={camera.id}
                label={camera.label}
                canManage={canManage}
                paused={camera.paused}
                clipConsentNeeded={camera.clipConsentNeeded}
              />
            ) : (
              <section key={camera.id} className="room-camera" aria-label={camera.label}>
                <div className={`room-camera-frame ${camera.snapshotUrl ? '' : 'is-empty'}`}>
                  {camera.snapshotUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={camera.snapshotUrl}
                      alt={`Last saved snapshot from ${camera.label}`}
                      width={640}
                      height={360}
                      loading="lazy"
                      decoding="async"
                    />
                  ) : (
                    <div className="room-camera-empty">
                      <CameraGlyph size={28} />
                      No saved snapshot from this camera.
                    </div>
                  )}
                </div>
                <div className="room-camera-bar">
                  <span className="font-bold text-ink">
                    {camera.label}
                    {camera.snapshotUrl ? ' · Last saved snapshot' : ''}
                  </span>
                </div>
                {/* Shown whether or not a snapshot is left, so this page tells the same
                  story as the Cameras page, which calls this camera Retired. */}
                <div className="room-camera-bar">
                  <span className="text-ink-2">
                    {BROWSER_CAMERA_RETIRED_REASON}, so this camera takes no new snapshots.
                    {canManage ? '' : ' Ask an owner or manager to remove it.'}
                  </span>
                  {canManage && (
                    <Link href="/camera" className="pm-teal-link">
                      Go to Cameras to remove it
                    </Link>
                  )}
                </div>
              </section>
            ),
          )}
          {cameras.length === 0 && (
            <section className="room-camera">
              <div className="room-camera-frame is-empty">
                <div className="room-camera-empty">
                  <CameraGlyph size={28} />
                  No camera connected to this room yet.
                  <div className="mt-0.5 flex flex-wrap justify-center gap-2.5">
                    <button
                      type="button"
                      className="pm-btn"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <UploadGlyph /> Upload images
                    </button>
                    {canEdit && (
                      <Link
                        href={`/camera/connect?room=${room.id}&roomName=${encodeURIComponent(room.name)}`}
                        className="pm-btn is-aqua"
                      >
                        <CameraGlyph />
                        Connect a camera
                      </Link>
                    )}
                  </div>
                </div>
              </div>
            </section>
          )}
        </div>
      </CameraLiveActivityProvider>

      <Tabs value={activeView} onValueChange={changeView} className="room-workspace">
        <TabsList aria-label="Room details">
          <TabsTrigger value="inventory">Inventory</TabsTrigger>
          <TabsTrigger value="activity">Activity</TabsTrigger>
        </TabsList>
        <TabsContent value="inventory" forceMount className="room-workspace-panel">
          {/* Inventory — open by default (inventory-first); counts shown, par edited
            inline once "Edit inventory & par levels" is on. */}
          <section className={`room-table ${editInventory ? 'is-editing' : ''}`}>
            {/* Header row: the collapse toggle on the left; when open, a grey pencil
              edit button (PM-186) matching the room-name edit on the right. Edit
              mode reveals inline par editing and a per-row delete action. */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                padding: '14px 20px',
                // Sit above the aqua par-column strip (.room-table::after, z-index 0)
                // with an opaque fill so it stays behind the rows, not over the edit
                // button.
                position: 'relative',
                zIndex: 1,
                background: 'var(--pm-elev)',
              }}
            >
              <button
                type="button"
                aria-expanded={invOpen}
                onClick={() => setInvOpen((v) => !v)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  background: 'none',
                  border: 0,
                  cursor: 'pointer',
                  font: 'inherit',
                  fontWeight: 700,
                  color: 'var(--pm-ink)',
                }}
              >
                <span aria-hidden>{invOpen ? '▾' : '▸'}</span>
                Inventory ({items.length})
              </button>
              {invOpen && canEdit && (
                <button
                  type="button"
                  className="pm-room-edit"
                  aria-pressed={editInventory}
                  aria-label={
                    editInventory ? 'Done editing inventory' : 'Edit inventory and target levels'
                  }
                  title={editInventory ? 'Done editing' : 'Edit inventory & target levels'}
                  style={editInventory ? { color: 'var(--pm-teal)' } : undefined}
                  onClick={() => {
                    // Leaving edit mode discards any unsaved par drafts.
                    if (editInventory) setParDrafts({});
                    setEditInventory((v) => !v);
                  }}
                >
                  <PencilIcon />
                </button>
              )}
            </div>

            {invOpen &&
              (editInventory ? (
                <>
                  {/* In edit mode a 4th column holds the per-row delete action. */}
                  <div
                    className="room-table-head"
                    style={
                      editInventory ? { gridTemplateColumns: '1fr 84px 124px 40px' } : undefined
                    }
                  >
                    <span>Item ({items.length})</span>
                    <span className="room-col-num">Count</span>
                    <span className="room-col-par">Target level</span>
                    {editInventory && <span aria-hidden />}
                  </div>
                  {items.length === 0 ? (
                    <div
                      style={{
                        padding: '32px 20px',
                        textAlign: 'center',
                        fontSize: 13.5,
                        color: 'var(--pm-ink-3)',
                      }}
                    >
                      No items in this room yet.
                    </div>
                  ) : (
                    <>
                      {(showAll ? items : items.slice(0, 10)).map((it) => {
                        // Zero on hand reads as urgent (PM-180): a tinted row, red
                        // count, and an "Out" tag. At/below par is a softer "Low".
                        const isOut = it.quantity === 0;
                        const isLow = !isOut && it.par > 0 && it.quantity <= it.par;
                        return (
                          <div
                            key={it.id}
                            className="room-table-row"
                            style={{
                              ...(isOut ? { background: 'var(--pm-err-bg)' } : {}),
                              ...(editInventory
                                ? { gridTemplateColumns: '1fr 84px 124px 40px' }
                                : {}),
                            }}
                          >
                            <span className="room-table-name">
                              {it.name}
                              {isOut && (
                                <span
                                  className="pm-pill is-err"
                                  style={{ marginLeft: 8, fontSize: 10.5 }}
                                >
                                  Out
                                </span>
                              )}
                              {/* A below-par item that a surplus room can cover reads as
                              a Move (violet) — not a buy. Shown alongside "Out" so an
                              empty-but-coverable row is obvious. */}
                              {(isOut || isLow) && it.verdict === 'move' ? (
                                <span
                                  className="pm-pill is-violet"
                                  style={{ marginLeft: 8, fontSize: 10.5 }}
                                >
                                  Move
                                </span>
                              ) : isLow ? (
                                <span
                                  className="pm-pill is-warn"
                                  style={{ marginLeft: 8, fontSize: 10.5 }}
                                >
                                  Low
                                </span>
                              ) : null}
                              {it.discrepancy ? (
                                <span style={{ marginLeft: 8 }}>
                                  <StockDiscrepancyPill discrepancy={it.discrepancy} />
                                </span>
                              ) : null}
                            </span>
                            <span
                              className="room-table-qty"
                              style={
                                isOut ? { color: 'var(--pm-err)', fontWeight: 700 } : undefined
                              }
                            >
                              {it.quantity}
                            </span>
                            <ParCell
                              item={it}
                              editable={editInventory}
                              value={parDrafts[it.id]}
                              disabled={savingPars}
                              onChange={(v) => setParDrafts((d) => ({ ...d, [it.id]: v }))}
                            />
                            {editInventory && (
                              <button
                                type="button"
                                className="pm-room-edit"
                                aria-label={`Delete ${it.name}`}
                                title="Delete item"
                                disabled={busy}
                                style={{ position: 'relative', zIndex: 1, justifySelf: 'end' }}
                                onClick={() => void deleteItem(it)}
                              >
                                <TrashGlyph />
                              </button>
                            )}
                          </div>
                        );
                      })}
                      {items.length > 10 && (
                        <button
                          type="button"
                          className="pm-collapse"
                          style={{
                            width: '100%',
                            padding: '12px 20px',
                            justifyContent: 'flex-start',
                          }}
                          onClick={() => setShowAll((v) => !v)}
                        >
                          <span aria-hidden>{showAll ? '▾' : '▸'}</span>{' '}
                          {showAll ? 'Show less' : `Show ${items.length - 10} more`}
                        </button>
                      )}
                    </>
                  )}
                  {parEdits.length > 0 && (
                    <div className="room-par-savebar">
                      <span style={{ fontSize: 12.5, color: 'var(--pm-ink-3)' }}>
                        {parEdits.length} unsaved target level change
                        {parEdits.length === 1 ? '' : 's'}
                      </span>
                      <div style={{ flex: 1 }} />
                      <button
                        type="button"
                        className="pm-btn"
                        disabled={savingPars}
                        onClick={() => setParDrafts({})}
                      >
                        Discard
                      </button>
                      <button
                        type="button"
                        className="pm-btn is-primary"
                        disabled={savingPars}
                        onClick={() => void saveParLevels()}
                      >
                        {savingPars ? 'Saving…' : 'Save target levels'}
                      </button>
                    </div>
                  )}
                </>
              ) : items.length === 0 ? (
                <div
                  style={{
                    padding: '32px 20px',
                    textAlign: 'center',
                    fontSize: 13.5,
                    color: 'var(--pm-ink-3)',
                  }}
                >
                  No items in this room yet.
                </div>
              ) : (
                <InventoryList
                  rows={listRows}
                  showLocation={false}
                  showPar
                  embedded
                  locationOptions={locationOptions}
                  categoryOptions={categoryOptions}
                />
              ))}
          </section>
        </TabsContent>
        <TabsContent value="activity" className="room-workspace-panel">
          <section className="room-activity-panel" aria-label="Recent activity">
            <h2>Recent activity</h2>
            <RoomActivityFeed entries={activity} unavailable={activityUnavailable} />
          </section>
        </TabsContent>
      </Tabs>
    </>
  );
}

/**
 * Par level — read-only navy text outside edit mode; a controlled inline editor
 * once the room is in edit mode. Edits are staged in the parent (`parDrafts`)
 * and committed together via the room-level "Save par levels" button (PM-176),
 * so typing never fires a save on its own. Falls back to the saved par when no
 * draft exists for the row.
 */
function ParCell({
  item,
  editable,
  value,
  disabled,
  onChange,
}: {
  item: RoomItem;
  editable: boolean;
  value: string | undefined;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  if (!editable) {
    return <span className="room-col-par room-par-static">{item.par}</span>;
  }

  return (
    <input
      className="loc-input room-par-input"
      type="number"
      min={0}
      inputMode="numeric"
      aria-label={`Target level for ${item.name}`}
      value={value ?? String(item.par)}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function PencilIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

/** Trash icon for the per-row delete action shown while inventory editing. */
function TrashGlyph() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M3 6h18" />
      <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  );
}

function UploadGlyph() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="M17 8l-5-5-5 5" />
      <path d="M12 3v12" />
    </svg>
  );
}

function CameraGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M3 8a2 2 0 0 1 2-2h2l1.5-2h7L19 6h0a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
      <circle cx="12" cy="12.5" r="3.2" />
    </svg>
  );
}
