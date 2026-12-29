'use client';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { CsvImporter } from '@/components/inventory/csv-importer';
import { downloadCsv, todayStamp as today } from '@/lib/export/download-csv';

/* Must agree with the `@media (max-width: 720px)` block styling
   .inv-lists-pop in design.css — the width where the panel stops being a
   dropdown and becomes a bottom sheet. */
const PHONE_QUERY = '(max-width: 720px)';

const subscribeToPhoneQuery = (onChange: () => void) => {
  const mq = window.matchMedia(PHONE_QUERY);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
};

/** True below 720px. SSR snapshot says desktop; the panel only renders after a
 *  click, so the pre-hydration value is never visible. */
function useIsPhone(): boolean {
  return useSyncExternalStore(
    subscribeToPhoneQuery,
    () => window.matchMedia(PHONE_QUERY).matches,
    () => false,
  );
}

/**
 * A single inventory row in export-friendly shape. The server page maps its
 * per-room stock rows into this serializable form and hands the full set to the
 * menu; the menu derives the "shopping list" (running-low items) on the client.
 */
export interface InventoryExportRow {
  name: string;
  category: string | null;
  location: string | null;
  quantity: number;
  unit: string;
  /** Per-room par (reorder point); null when no par is set for this room. */
  par: number | null;
  /** Raw ItemStatus — used to filter the shopping list and label the status. */
  status: string;
  daysRemaining: number | null;
  daysLabel: string;
}

const STATUS_LABEL: Record<string, string> = {
  running_low: 'Critical',
  getting_low: 'Low',
  plenty: 'Good',
  overstocked: 'Overstocked',
  help_me: 'Needs setup',
  no_target: 'No target',
};

const statusLabel = (s: string) => STATUS_LABEL[s] ?? s;

// Running-low = the two below-par states the rest of the app treats as "needs
// attention". These are the rows that make up the shopping list.
const isLow = (s: string) => s === 'running_low' || s === 'getting_low';

/**
 * Combined "Lists" control for the inventory header. One dropdown that both
 * exports the inventory as CSV (full list or a running-low shopping list) and,
 * for admins, imports items from a CSV/Excel file. Import swaps the popover to
 * an embedded importer view; export is generated on the client from the rows
 * already loaded — no extra round-trip.
 */
export function ListsMenu({
  rows,
  canImport,
  triggerLabel = 'Lists',
  triggerClassName = 'pm-btn',
}: {
  rows: InventoryExportRow[];
  canImport: boolean;
  triggerLabel?: string;
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'menu' | 'import' | 'export-full' | 'export-shopping'>('menu');
  const ref = useRef<HTMLDivElement>(null);
  // The panel is portalled out of `ref`'s subtree on phones, so outside-click
  // containment has to consult it separately.
  const panelRef = useRef<HTMLDivElement>(null);
  const isPhone = useIsPhone();

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || panelRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Reset to the menu view whenever the popover closes so it never reopens
  // mid-import — adjusted during render (the documented pattern) instead of a setState-only effect (react-hooks/set-state-in-effect).
  const [prevOpen, setPrevOpen] = useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (!open) setView('menu');
  }

  const exportFull = () => {
    downloadCsv(
      `inventory-${today()}.csv`,
      ['Item', 'Category', 'Location', 'On hand', 'Unit', 'Target level', 'Status', 'Re-order in'],
      rows.map((r) => [
        r.name,
        r.category ?? '',
        r.location ?? 'Unassigned',
        r.quantity,
        r.unit,
        r.par ?? '',
        statusLabel(r.status),
        r.daysLabel,
      ]),
    );
    setOpen(false);
  };

  const lowRows = useMemo(
    () =>
      rows
        .filter((r) => isLow(r.status))
        // Critical (running_low) before Low (getting_low), then biggest shortfall first.
        .sort((a, b) => {
          if (a.status !== b.status) return a.status === 'running_low' ? -1 : 1;
          return shortBy(b) - shortBy(a);
        }),
    [rows],
  );

  const exportShopping = () => {
    downloadCsv(
      `shopping-list-${today()}.csv`,
      ['Item', 'Location', 'On hand', 'Unit', 'Target level', 'Short by', 'Status'],
      lowRows.map((r) => [
        r.name,
        r.location ?? 'Unassigned',
        r.quantity,
        r.unit,
        r.par ?? '',
        shortBy(r) || '',
        statusLabel(r.status),
      ]),
    );
    setOpen(false);
  };

  const wide = view !== 'menu';

  const overlay = open && (
    <>
      {/* Phone-only dim layer behind the bottom-sheet form of the panel
          (display:none on wide screens, where outside-click still closes). */}
      <div className="inv-lists-backdrop" aria-hidden="true" onClick={() => setOpen(false)} />
      <div
        ref={panelRef}
        role={wide ? 'dialog' : 'menu'}
        aria-label={wide ? 'Inventory list' : 'Inventory lists'}
        className={wide ? 'inv-lists-pop is-wide' : 'inv-lists-pop'}
        // Portalled out of the "+" actions popover's subtree on phones, so a
        // press in here reads as "outside" to that menu's document-level
        // closer and would unmount this whole component. Stop it at the
        // panel — same trick as the add-item sheet.
        onMouseDown={(e) => e.stopPropagation()}
      >
        {view === 'import' ? (
          <>
            <BackToLists onClick={() => setView('menu')} />
            <CsvImporter embedded onDone={() => setOpen(false)} />
          </>
        ) : view === 'export-full' ? (
          <>
            <BackToLists onClick={() => setView('menu')} />
            <ExportPreview
              title="Full inventory"
              columns={['Item', 'Location', 'On hand', 'Status']}
              rows={rows.map((r) => [
                r.name,
                r.location ?? 'Unassigned',
                String(r.quantity),
                statusLabel(r.status),
              ])}
              onDownload={exportFull}
            />
          </>
        ) : view === 'export-shopping' ? (
          <>
            <BackToLists onClick={() => setView('menu')} />
            <ExportPreview
              title="Shopping list"
              columns={['Item', 'Location', 'Short by', 'Status']}
              rows={lowRows.map((r) => [
                r.name,
                r.location ?? 'Unassigned',
                String(shortBy(r) || ''),
                statusLabel(r.status),
              ])}
              onDownload={exportShopping}
            />
          </>
        ) : (
          <>
            <MenuLabel>Export</MenuLabel>
            <MenuAction
              title="Full inventory"
              sub={`${rows.length} item${rows.length === 1 ? '' : 's'} · CSV`}
              onClick={() => setView('export-full')}
            />
            <MenuAction
              title="Shopping list"
              sub={
                lowRows.length > 0 ? `${lowRows.length} running low · CSV` : 'Nothing low right now'
              }
              disabled={lowRows.length === 0}
              onClick={() => setView('export-shopping')}
            />
            {canImport && (
              <>
                <MenuLabel>Import</MenuLabel>
                <MenuAction
                  title="Import from file"
                  sub="CSV or Excel"
                  onClick={() => setView('import')}
                />
              </>
            )}
          </>
        )}
      </div>
    </>
  );

  return (
    <div ref={ref} className="inv-lists-menu">
      <button
        type="button"
        className={triggerClassName}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <ListIcon /> {triggerLabel}
        <Chevron open={open} />
      </button>

      {/* On a phone the panel is a bottom sheet and must escape .pm-main's
          z-index:1 stacking context to layer like the rest of the overlay
          system — portal it to <body>. On wide screens it stays in place,
          anchored to this wrapper. Only rendered while open, so document is
          always available. */}
      {isPhone ? overlay && createPortal(overlay, document.body) : overlay}
    </div>
  );
}

/** Centered "← Back to lists" affordance shared by every sub-view. */
function BackToLists({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      className="pm-menu-item"
      onClick={onClick}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        marginBottom: 10,
      }}
    >
      <BackIcon />
      <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--pm-ink-2)' }}>Back to lists</span>
    </button>
  );
}

/**
 * Read-only preview of an export before the CSV downloads. Shows the key
 * columns for scanning (the downloaded file carries the full column set) with
 * a scrollable body capped at the first 50 rows.
 */
function ExportPreview({
  title,
  columns,
  rows,
  onDownload,
}: {
  title: string;
  columns: string[];
  rows: string[][];
  onDownload: () => void;
}) {
  return (
    <div className="w-full space-y-3 text-left">
      <div className="rounded-md border">
        <div className="border-b bg-muted px-3 py-2 text-xs font-medium">
          {title} · {rows.length} row{rows.length === 1 ? '' : 's'}
        </div>
        <div className="max-h-72 overflow-y-auto">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-muted/60 text-left">
              <tr>
                {columns.map((c) => (
                  <th key={c} className="px-2 py-1">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 50).map((cells, i) => (
                <tr key={i} className="border-t">
                  {cells.map((cell, j) => (
                    <td key={j} className="px-2 py-1">
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length > 50 && (
            <p className="px-2 py-2 text-tiny font-medium uppercase tracking-wider text-navy-50">
              +{rows.length - 50} more in the file.
            </p>
          )}
        </div>
      </div>
      <div className="flex justify-end">
        <button type="button" className="pm-btn is-primary" onClick={onDownload}>
          <DownloadIcon /> Download CSV
        </button>
      </div>
    </div>
  );
}

function MenuLabel({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        fontSize: 11,
        fontWeight: 700,
        letterSpacing: '0.04em',
        textTransform: 'uppercase',
        color: 'var(--pm-ink-3)',
        padding: '8px 10px 4px',
      }}
    >
      {children}
    </div>
  );
}

function MenuAction({
  title,
  sub,
  disabled,
  onClick,
}: {
  title: string;
  sub: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className="pm-menu-item"
      disabled={disabled}
      onClick={onClick}
    >
      <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--pm-ink)' }}>{title}</div>
      <div style={{ fontSize: 12, color: 'var(--pm-ink-3)', marginTop: 2 }}>{sub}</div>
    </button>
  );
}

/** Units short of par (0 when at/above par or no par set). */
function shortBy(r: InventoryExportRow): number {
  if (r.par == null) return 0;
  return Math.max(0, r.par - r.quantity);
}

function ListIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
      <path d="M80,64a8,8,0,0,1,8-8H216a8,8,0,0,1,0,16H88A8,8,0,0,1,80,64Zm136,56H88a8,8,0,0,0,0,16H216a8,8,0,0,0,0-16Zm0,64H88a8,8,0,0,0,0,16H216a8,8,0,0,0,0-16ZM44,52A12,12,0,1,0,56,64,12,12,0,0,0,44,52Zm0,64a12,12,0,1,0,12,12A12,12,0,0,0,44,116Zm0,64a12,12,0,1,0,12,12A12,12,0,0,0,44,180Z" />
    </svg>
  );
}

function BackIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
      <path d="M224,128a8,8,0,0,1-8,8H59.31l58.35,58.34a8,8,0,0,1-11.32,11.32l-72-72a8,8,0,0,1,0-11.32l72-72a8,8,0,0,1,11.32,11.32L59.31,120H216A8,8,0,0,1,224,128Z" />
    </svg>
  );
}

function DownloadIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
      <path d="M224,144v64a8,8,0,0,1-8,8H40a8,8,0,0,1-8-8V144a8,8,0,0,1,16,0v56H208V144a8,8,0,0,1,16,0Zm-101.66,5.66a8,8,0,0,0,11.32,0l40-40a8,8,0,0,0-11.32-11.32L136,124.69V32a8,8,0,0,0-16,0v92.69L93.66,98.34a8,8,0,0,0-11.32,11.32Z" />
    </svg>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 256 256"
      fill="currentColor"
      aria-hidden="true"
      style={{
        marginLeft: 2,
        transition: 'transform var(--pm-dur-fast) var(--pm-ease-standard)',
        transform: open ? 'rotate(180deg)' : 'none',
      }}
    >
      <path d="M213.66,101.66l-80,80a8,8,0,0,1-11.32,0l-80-80A8,8,0,0,1,53.66,90.34L128,164.69l74.34-74.35a8,8,0,0,1,11.32,11.32Z" />
    </svg>
  );
}
