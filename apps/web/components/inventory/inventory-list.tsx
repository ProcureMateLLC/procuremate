'use client';

import { useMemo, useState, useTransition } from 'react';
import Link from 'next/link';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { CategoryIcon, CATEGORIES, type CategoryKey } from '@/components/inventory/category-icon';
import { ProductImage } from '@/components/buy/product-image';
import { QuickAdjustButtons } from '@/components/inventory/quick-adjust';
import { Caret, LocationSelect, PinSm } from '@/components/inventory/location-select';
import { CategorySelect } from '@/components/inventory/category-select';
import { InventoryStatusPill } from '@/components/inventory/inventory-status-pill';
import { StockDiscrepancyPill } from '@/components/inventory/stock-discrepancy-pill';
import { SoftRemoveDialog } from '@/components/inventory/soft-remove-dialog';
import { MergeItemDialog } from '@/components/inventory/merge-item-dialog';
import type { ItemStatus } from '@/lib/inventory/status';
import type { ItemVerdict } from '@/lib/inventory/reorder-engine';
import type { RoomSlice } from '@/lib/inventory/aggregate-by-item';
import type { StockDiscrepancyView } from '@/lib/inventory/stock-discrepancies';

export interface InventoryListRow {
  id: string;
  name: string;
  category: string | null;
  zone: string | null;
  vendor: string | null;
  iconKey: CategoryKey;
  /** PM-520: the retailer photo the item page shows; absent or null keeps the icon. */
  imageUrl?: string | null;
  locationId: string | null;
  locationName: string | null;
  quantity: number;
  unit: string;
  reorderPoint: number | null;
  daysRemaining: number | null;
  daysLabel: string;
  usagePerWeek: number | null;
  extendedStatus: ItemStatus | 'conflict' | 'needs_review';
  /** Buy-board-aligned action for a below-par row: purchase vs internal move. */
  verdict: ItemVerdict;
  /** PM-621: "Count may be off" or a corrected recount, shown beside the status. */
  discrepancy?: StockDiscrepancyView | null;
  /** PM-167: per-room breakdown when this row aggregates several stock rows. */
  rooms?: RoomSlice[];
  /** PM-167: true when the row sums >1 underlying stock row. */
  isAggregate?: boolean;
  /** The underlying per-room stock records — an aggregate expands into one
   * editable sub-row per member. */
  members?: InventoryListRow[];
  /** PM-253: enables "Merge into another item…" (null/absent = help-me row or
   * a caller that doesn't supply it — the action hides). */
  canonicalItemId?: string | null;
}

interface LocationOption {
  id: string;
  name: string;
}

/**
 * Client-rendered inventory list with multi-select + bulk actions. A checkbox
 * sits over each row's thumbnail (and a "select all" lives in the header);
 * selecting rows reveals a bar to bulk-move them to a location or remove them.
 * Moving is deliberately one accessible workflow: select one or more rows,
 * then choose “Move to” in the bulk bar. This works on keyboard and mobile and
 * keeps quantity editing separate from room placement.
 */
export function InventoryList({
  rows,
  showLocation,
  locationOptions,
  categoryOptions = [],
  showPar = false,
  embedded = false,
}: {
  rows: InventoryListRow[];
  showLocation: boolean;
  locationOptions: LocationOption[];
  /** Every custom category in use across the ORG (not just this view), so a
   *  category coined in one room is offered as an option in every other room. */
  categoryOptions?: string[];
  /** Show a read-only PAR column (used on room/location pages). */
  showPar?: boolean;
  /** Drop the card chrome (shadow/fill) when nested inside another card. */
  embedded?: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const [, startTransition] = useTransition();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  // Custom categories offered as reusable options in every row's category picker,
  // so a category the user coined ("Drinks") comes back on the next item instead
  // of being retyped or collapsing into "Other". Unions the org-wide list (works
  // across rooms/views) with anything present in the current rows (covers a value
  // just set before the server list refreshes).
  const customCategories = useMemo(() => {
    const canonical = new Set<string>(CATEGORIES.map((c) => c.id));
    const seen = new Set<string>();
    const out: string[] = [];
    for (const c of [...categoryOptions, ...rows.map((r) => r.category)]) {
      const t = c?.trim();
      if (!t) continue;
      const key = t.toLowerCase();
      if (canonical.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push(t);
    }
    return out.sort((a, b) => a.localeCompare(b));
  }, [rows, categoryOptions]);

  // Drop selections that no longer exist after a refresh (e.g. removed rows) —
  // adjusted during render (the documented pattern) instead of a setState-only effect (react-hooks/set-state-in-effect).
  const [prevRows, setPrevRows] = useState(rows);
  if (prevRows !== rows) {
    setPrevRows(rows);
    setSelected((prev) => {
      const ids = new Set(rows.map((r) => r.id));
      const next = new Set([...prev].filter((id) => ids.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }

  // Every row is selectable, keyed by its row id. An aggregate row (PM-167)
  // stands in for several underlying stock rows, so at action time its id is
  // expanded to its member stock ids (see `expandIds`) — that keeps the "N
  // selected" count matching the visible rows while bulk actions still hit real
  // stock records.
  const allSelected = rows.length > 0 && selected.size === rows.length;
  const count = selected.size;

  // Turn selected row ids into concrete stock ids the bulk APIs understand.
  const expandIds = (ids: string[]): string[] =>
    ids.flatMap((id) => {
      const row = rows.find((r) => r.id === id);
      return row?.isAggregate ? (row.members ?? []).map((m) => m.id) : [id];
    });

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleAll = () =>
    setSelected((prev) => (prev.size === rows.length ? new Set() : new Set(rows.map((r) => r.id))));
  const clear = () => setSelected(new Set());

  async function runBulk(action: (id: string) => Promise<boolean>, verb: string): Promise<void> {
    if (busy || count === 0) return;
    setBusy(true);
    const ids = expandIds([...selected]);
    const results = await Promise.all(ids.map(action));
    setBusy(false);
    const okCount = results.filter(Boolean).length;
    if (okCount === ids.length) {
      toast.success(`${verb} ${okCount} item${okCount === 1 ? '' : 's'}`);
    } else {
      toast.error(`${verb} ${okCount} of ${ids.length} — some failed`);
    }
    clear();
    startTransition(() => router.refresh());
  }

  // Bulk move relocates every selected item to one room in a single atomic action
  // (apply_transfer per item server-side, so each move is audited and merges into
  // the destination). PM-332: the whole order lands or nothing does, so there's no
  // partial-move outcome to report — success or a clean retry.
  async function bulkMove(locationId: string): Promise<void> {
    if (busy || count === 0) return;
    setBusy(true);
    const ids = expandIds([...selected]);
    try {
      const res = await fetch('/api/inventory/bulk-transfer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ item_ids: ids, to_location_id: locationId }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { moved?: number };
      } | null;
      if (res.ok && json?.ok) {
        const moved = json.data?.moved ?? 0;
        toast.success(`Moved ${moved} item${moved === 1 ? '' : 's'}`);
      } else {
        toast.error('Couldn’t move the order — nothing changed, try again');
      }
    } catch {
      toast.error('Move failed — please try again');
    } finally {
      setBusy(false);
      clear();
      startTransition(() => router.refresh());
    }
  }

  const bulkDelete = async () => {
    const ok = await confirm({
      title: `Remove ${count} item${count === 1 ? '' : 's'}?`,
      description:
        'They’ll be hidden from inventory and any pending recommendations cancelled. You can re-add them later.',
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (!ok) return;
    await runBulk(
      (id) =>
        fetch(`/api/inventory/${id}`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: null }),
        })
          .then((r) => r.ok)
          .catch(() => false),
      'Removed',
    );
  };

  // Bulk categorize sets one category across every selected item in a single
  // atomic request (the bulk set_category action).
  async function bulkCategorize(category: string): Promise<void> {
    if (busy || count === 0) return;
    setBusy(true);
    const ids = expandIds([...selected]);
    try {
      const res = await fetch('/api/inventory/bulk', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'set_category', ids, category }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: { message: string };
      } | null;
      if (res.ok && json?.ok)
        toast.success(`Categorized ${ids.length} item${ids.length === 1 ? '' : 's'}`);
      else toast.error(json?.error?.message ?? 'Could not set category');
    } catch {
      toast.error('Could not set category');
    } finally {
      setBusy(false);
      clear();
      startTransition(() => router.refresh());
    }
  }

  return (
    <>
      {count > 0 && (
        <BulkBar
          count={count}
          locations={locationOptions}
          busy={busy}
          onMove={(id) => void bulkMove(id)}
          onCategorize={(c) => void bulkCategorize(c)}
          onDelete={() => void bulkDelete()}
          onClear={clear}
        />
      )}
      <section
        className={embedded ? '' : 'pm-card'}
        style={{
          padding: 0,
          background: embedded ? 'transparent' : 'var(--pm-elev)',
          boxShadow: embedded ? 'none' : 'var(--pm-shadow-lg)',
        }}
      >
        <div
          className={`inv-list-head ${showLocation ? 'has-loc' : ''} ${showPar ? 'has-par' : ''}`}
        >
          <div className="inv-lead">
            <input
              type="checkbox"
              className="inv-check inv-check-head"
              aria-label="Select all items"
              checked={allSelected}
              onChange={toggleAll}
            />
          </div>
          <div>Item</div>
          {showLocation && <div>Location</div>}
          <div>On hand</div>
          <div>Re-order by</div>
          <div>Status</div>
          {showPar && <div className="inv-par-col">Target level</div>}
          <div />
        </div>
        {rows.map((row) =>
          row.isAggregate ? (
            <AggregateItemRow
              key={row.id}
              row={row}
              showLocation={showLocation}
              showPar={showPar}
              customCategories={customCategories}
              selected={selected.has(row.id)}
              onToggle={() => toggle(row.id)}
            />
          ) : (
            <ItemRow
              key={row.id}
              row={row}
              showLocation={showLocation}
              showPar={showPar}
              locationOptions={locationOptions}
              customCategories={customCategories}
              selected={selected.has(row.id)}
              onToggle={() => toggle(row.id)}
            />
          ),
        )}
      </section>
      {/* Reserve space so the floating bulk bar never hides the last rows. */}
      {count > 0 && <div aria-hidden style={{ height: 96 }} />}
    </>
  );
}

function ItemRow({
  row,
  showLocation,
  showPar,
  locationOptions,
  customCategories,
  selected,
  onToggle,
}: {
  row: InventoryListRow;
  showLocation: boolean;
  showPar: boolean;
  locationOptions: LocationOption[];
  customCategories: string[];
  selected: boolean;
  onToggle: () => void;
}) {
  // Dialogs render OUTSIDE the row's <Link> so their clicks can't bubble into
  // the anchor and trigger navigation.
  const [dialog, setDialog] = useState<'none' | 'remove' | 'merge'>('none');
  const reorderDate = computeReorderDate(row.daysRemaining);
  const reorderColor =
    row.extendedStatus === 'running_low'
      ? 'var(--pm-err)'
      : row.extendedStatus === 'getting_low'
        ? 'var(--pm-warn)'
        : 'var(--pm-ink)';

  return (
    <div className="inv-rowwrap">
      <Link
        href={`/inventory/${row.id}`}
        className={`inv-row ${showLocation ? 'has-loc' : ''} ${showPar ? 'has-par' : ''} ${selected ? 'is-selected' : ''}`}
      >
        <div className="inv-lead">
          <span
            className={`inv-rowicon pm-thumb${row.imageUrl ? 'has-photo' : ''}`}
            style={{ color: 'var(--pm-ink-2)' }}
          >
            {row.imageUrl ? (
              <ProductImage
                name={row.name}
                category={row.category}
                productUrl={null}
                imageUrl={row.imageUrl}
                iconSize={22}
              />
            ) : (
              <CategoryIcon id={row.iconKey} size={22} />
            )}
          </span>
        </div>
        <div>
          <div style={{ fontWeight: 600 }}>{row.name}</div>
          <div className="inv-cat-line">
            <CategorySelect
              ids={[row.id]}
              value={row.category}
              displayName={row.name}
              customCategories={customCategories}
            />
            {[row.zone, row.vendor].filter(Boolean).length > 0 && (
              <span style={{ fontSize: 12, color: 'var(--pm-ink-3)' }}>
                {[row.zone, row.vendor].filter(Boolean).join(' · ')}
              </span>
            )}
          </div>
        </div>
        {showLocation && (
          <div>
            <LocationSelect itemId={row.id} value={row.locationId} locations={locationOptions} />
          </div>
        )}
        <div>
          <QuickAdjustButtons itemId={row.id} quantity={row.quantity} unit={row.unit} />
          {!showPar && row.reorderPoint != null && (
            <div style={{ fontSize: 11, color: 'var(--pm-ink-3)', marginTop: 3 }}>
              target level {row.reorderPoint}
            </div>
          )}
        </div>
        <div>
          {reorderDate ? (
            <>
              <div style={{ fontSize: 13, color: reorderColor, fontWeight: 600 }}>
                {reorderDate.day} · {reorderDate.date}
              </div>
              <div style={{ fontSize: 12, color: 'var(--pm-ink-3)' }}>
                {row.daysLabel}
                {row.usagePerWeek != null ? ` at ${row.usagePerWeek}/wk` : ''}
              </div>
            </>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--pm-ink-3)' }}>no schedule yet</div>
          )}
        </div>
        <div className="inv-status-pills">
          <InventoryStatusPill status={row.extendedStatus} verdict={row.verdict} itemId={row.id} />
          <StockDiscrepancyPill discrepancy={row.discrepancy} placement="in-link" />
        </div>
        {showPar && <div className="inv-par-col inv-par-val">{row.reorderPoint ?? '—'}</div>}
        <RowActions
          itemName={row.name}
          onMerge={row.canonicalItemId ? () => setDialog('merge') : undefined}
          onRemove={() => setDialog('remove')}
        />
      </Link>
      {/* The select checkbox lives OUTSIDE the row's <a> so ticking it toggles
          selection through a native change event without also navigating into
          the item. It's positioned over the lead cell (see .inv-check-overlay). */}
      <input
        type="checkbox"
        className="inv-check-overlay"
        aria-label={`Select ${row.name}`}
        checked={selected}
        onChange={onToggle}
      />
      {dialog === 'remove' && (
        <SoftRemoveDialog
          itemIds={[row.id]}
          itemName={row.name}
          cascadedRecsCount={0}
          onClose={() => setDialog('none')}
        />
      )}
      {dialog === 'merge' && (
        <MergeItemDialog
          itemId={row.id}
          itemName={row.name}
          excludeIds={[row.id, ...(row.members ?? []).map((m) => m.id)]}
          onClose={() => setDialog('none')}
        />
      )}
    </div>
  );
}

/**
 * PM-167: one item that spans several stock rows (the same item across rooms, or
 * pre-Layer-3 same-room duplicates). The parent shows the summed quantity and a
 * locations summary; clicking it expands into one EDITABLE sub-row per room so
 * every per-room quantity can be adjusted inline (matching single-stock rows).
 */
function AggregateItemRow({
  row,
  showLocation,
  showPar,
  customCategories,
  selected,
  onToggle,
}: {
  row: InventoryListRow;
  showLocation: boolean;
  showPar: boolean;
  customCategories: string[];
  selected: boolean;
  onToggle: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<'none' | 'remove' | 'merge'>('none');
  const members = row.members ?? [];
  const rooms = row.rooms ?? [];
  const reorderDate = computeReorderDate(row.daysRemaining);
  const reorderColor =
    row.extendedStatus === 'running_low'
      ? 'var(--pm-err)'
      : row.extendedStatus === 'getting_low'
        ? 'var(--pm-warn)'
        : 'var(--pm-ink)';
  const summary =
    rooms.length > 1 ? `${rooms.length} locations` : (rooms[0]?.locationName ?? 'Unassigned');

  return (
    <>
      <div
        className={`inv-row ${showLocation ? 'has-loc' : ''} ${showPar ? 'has-par' : ''} ${selected ? 'is-selected' : ''}`}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          // Only the row itself expands — Enter/Space on an interactive child
          // (kebab, checkbox) must not also toggle the row.
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setOpen((o) => !o);
          }
        }}
      >
        <div className="inv-lead">
          <span
            className={`inv-rowicon pm-thumb${row.imageUrl ? 'has-photo' : ''}`}
            style={{ color: 'var(--pm-ink-2)' }}
          >
            {row.imageUrl ? (
              <ProductImage
                name={row.name}
                category={row.category}
                productUrl={null}
                imageUrl={row.imageUrl}
                iconSize={22}
              />
            ) : (
              <CategoryIcon id={row.iconKey} size={22} />
            )}
          </span>
          {/* Selecting an aggregate selects all its member stock rows at action
              time; stopPropagation so the row's expand toggle doesn't fire. */}
          <input
            type="checkbox"
            className="inv-check"
            aria-label={`Select ${row.name}`}
            checked={selected}
            onChange={onToggle}
            onClick={(e) => {
              e.stopPropagation();
            }}
          />
        </div>
        <div>
          <div style={{ fontWeight: 600 }}>
            <Link
              href={`/inventory/${row.id}`}
              onClick={(e) => e.stopPropagation()}
              style={{ color: 'inherit', textDecoration: 'none' }}
            >
              {row.name}
            </Link>
          </div>
          <div className="inv-cat-line" onClick={(e) => e.stopPropagation()}>
            <CategorySelect
              ids={members.length ? members.map((m) => m.id) : [row.id]}
              value={row.category}
              displayName={row.name}
              customCategories={customCategories}
            />
            {row.vendor ? (
              <span style={{ fontSize: 12, color: 'var(--pm-ink-3)' }}>{row.vendor}</span>
            ) : null}
          </div>
        </div>
        {showLocation && (
          <div>
            {/* The locations summary doubles as the expand affordance (caret rotates). */}
            <span className="inv-loc-pill inv-loc-trigger" aria-hidden>
              <PinSm />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{summary}</span>
              <span className={`inv-agg-caret ${open ? 'is-open' : ''}`}>
                <Caret />
              </span>
            </span>
          </div>
        )}
        <div>
          <div style={{ fontWeight: 600 }}>
            {row.quantity}
            {row.unit ? ` ${row.unit}` : ''}
          </div>
          {!showPar && row.reorderPoint != null && (
            <div style={{ fontSize: 11, color: 'var(--pm-ink-3)', marginTop: 3 }}>
              target level {row.reorderPoint}
            </div>
          )}
        </div>
        <div>
          {reorderDate ? (
            <>
              <div style={{ fontSize: 13, color: reorderColor, fontWeight: 600 }}>
                {reorderDate.day} · {reorderDate.date}
              </div>
              <div style={{ fontSize: 12, color: 'var(--pm-ink-3)' }}>
                {row.daysLabel}
                {row.usagePerWeek != null ? ` at ${row.usagePerWeek}/wk` : ''}
              </div>
            </>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--pm-ink-3)' }}>no schedule yet</div>
          )}
        </div>
        <div className="inv-status-pills">
          <InventoryStatusPill status={row.extendedStatus} verdict={row.verdict} itemId={row.id} />
          <StockDiscrepancyPill discrepancy={row.discrepancy} placement="in-link" />
        </div>
        {showPar && <div className="inv-par-col inv-par-val">{row.reorderPoint ?? '—'}</div>}
        <RowActions
          itemName={row.name}
          onMerge={row.canonicalItemId ? () => setDialog('merge') : undefined}
          onRemove={() => setDialog('remove')}
        />
      </div>
      {open && members.map((m) => <MemberRow key={m.id} member={m} />)}
      {dialog === 'remove' && (
        <SoftRemoveDialog
          itemIds={members.map((m) => m.id)}
          itemName={row.name}
          cascadedRecsCount={0}
          onClose={() => setDialog('none')}
        />
      )}
      {dialog === 'merge' && (
        <MergeItemDialog
          itemId={row.id}
          itemName={row.name}
          excludeIds={[row.id, ...members.map((m) => m.id)]}
          onClose={() => setDialog('none')}
        />
      )}
    </>
  );
}

/**
 * One editable per-room sub-row of an expanded aggregate: a clean indented flex
 * row (elbow + room pill + quantity stepper on the left; schedule, status, and a
 * move/remove menu on the right). Fully editable, like a single-stock row.
 */
function MemberRow({ member }: { member: InventoryListRow }) {
  const [dialog, setDialog] = useState<'none' | 'remove'>('none');
  const reorderDate = computeReorderDate(member.daysRemaining);
  const reorderColor =
    member.extendedStatus === 'running_low'
      ? 'var(--pm-err)'
      : member.extendedStatus === 'getting_low'
        ? 'var(--pm-warn)'
        : 'var(--pm-ink)';
  const roomName = member.locationName ?? 'Unassigned';

  return (
    <>
      <div className="inv-subrow">
        <span className="inv-subrow-elbow" aria-hidden>
          ↳
        </span>
        <span className="inv-loc-pill">
          <PinSm />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{roomName}</span>
        </span>
        <div className="inv-subrow-qty">
          <QuickAdjustButtons itemId={member.id} quantity={member.quantity} unit={member.unit} />
          {member.reorderPoint != null && (
            <span className="inv-subrow-par">target level {member.reorderPoint}</span>
          )}
        </div>
        <div className="inv-subrow-tail">
          <span className="inv-subrow-sched">
            {reorderDate ? (
              <>
                <b style={{ color: reorderColor }}>
                  {reorderDate.day} · {reorderDate.date}
                </b>{' '}
                · {member.daysLabel}
              </>
            ) : (
              'no schedule yet'
            )}
          </span>
          <InventoryStatusPill
            status={member.extendedStatus}
            verdict={member.verdict}
            itemId={member.id}
          />
          <StockDiscrepancyPill discrepancy={member.discrepancy} placement="in-link" />
          <RowActions
            itemName={`${member.name} in ${roomName}`}
            onRemove={() => setDialog('remove')}
          />
        </div>
      </div>
      {dialog === 'remove' && (
        <SoftRemoveDialog
          itemIds={[member.id]}
          itemName={`${member.name} in ${roomName}`}
          cascadedRecsCount={0}
          onClose={() => setDialog('none')}
        />
      )}
    </>
  );
}

function RowActions({
  itemName,
  onMerge,
  onRemove,
}: {
  itemName: string;
  /** PM-253: omitted for help-me rows / callers without a canonical item id. */
  onMerge?: () => void;
  onRemove: () => void;
}) {
  // Radix renders the menu in a portal, so the table card's overflow can no
  // longer clip it on the last rows, and it flips upward when there is no room
  // below. Portal events still bubble through React to the row, hence stop().
  const stop = (e: React.SyntheticEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div onClick={stop}>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button type="button" className="inv-row-kebab" aria-label={`Actions for ${itemName}`}>
            <KebabIcon />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            className="inv-loc-menu is-floating"
            align="end"
            sideOffset={4}
            collisionPadding={8}
            onClick={stop}
          >
            {onMerge && (
              <DropdownMenu.Item className="inv-loc-menu-item" onSelect={onMerge}>
                Merge into another item…
              </DropdownMenu.Item>
            )}
            <DropdownMenu.Item
              className="inv-loc-menu-item"
              style={{ color: 'var(--pm-err)' }}
              onSelect={onRemove}
            >
              Remove from inventory
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
}

function BulkBar({
  count,
  locations,
  busy,
  onMove,
  onCategorize,
  onDelete,
  onClear,
}: {
  count: number;
  locations: LocationOption[];
  busy: boolean;
  onMove: (locationId: string) => void;
  onCategorize: (category: string) => void;
  onDelete: () => void;
  onClear: () => void;
}) {
  return (
    <div className="inv-bulkbar">
      <span style={{ fontWeight: 600, fontSize: 13 }}>{count} selected</span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginLeft: 'auto' }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          Categorize
          <select
            defaultValue=""
            disabled={busy}
            onChange={(e) => {
              if (e.target.value) {
                onCategorize(e.target.value);
                e.target.value = '';
              }
            }}
            style={{
              padding: '6px 10px',
              border: '1px solid var(--pm-line)',
              borderRadius: 8,
              fontSize: 13,
              background: 'var(--pm-elev)',
            }}
          >
            <option value="">category…</option>
            {CATEGORIES.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          Move to
          <select
            defaultValue=""
            disabled={busy}
            onChange={(e) => {
              if (e.target.value) {
                onMove(e.target.value);
                e.target.value = '';
              }
            }}
            style={{
              padding: '6px 10px',
              border: '1px solid var(--pm-line)',
              borderRadius: 8,
              fontSize: 13,
              background: 'var(--pm-elev)',
            }}
          >
            <option value="">location…</option>
            {locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="pm-btn"
          style={{ color: 'var(--pm-err)' }}
          disabled={busy}
          onClick={onDelete}
        >
          Delete
        </button>
        <button type="button" className="pm-btn" disabled={busy} onClick={onClear}>
          Clear
        </button>
      </div>
    </div>
  );
}

function computeReorderDate(daysRemaining: number | null): { day: string; date: string } | null {
  if (daysRemaining == null) return null;
  const d = new Date();
  d.setDate(d.getDate() + Math.max(0, daysRemaining - 3));
  return {
    day: d.toLocaleDateString(undefined, { weekday: 'short' }),
    date: d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
  };
}

function KebabIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 256 256" fill="currentColor" aria-hidden>
      <path d="M128,96a32,32,0,1,0,32,32A32,32,0,0,0,128,96Zm0-40a32,32,0,1,0-32-32A32,32,0,0,0,128,56Zm0,144a32,32,0,1,0,32,32A32,32,0,0,0,128,200Z" />
    </svg>
  );
}
