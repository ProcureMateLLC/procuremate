'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { AddBuildingButton } from '@/components/locations/add-building-button';
import { AddRoomButton } from '@/components/locations/add-room-button';
import { ListsMenu, type InventoryExportRow } from '@/components/inventory/lists-menu';
import { I } from '@/components/design/icons';
import { useMounted } from '@/components/shared/use-mounted';

interface Option {
  id: string;
  name: string;
}

export function InventoryActionsMenu({
  rooms,
  buildings,
  canManage,
  exportRows,
}: {
  rooms: Option[];
  buildings: Option[];
  canManage: boolean;
  exportRows: InventoryExportRow[];
}) {
  const [open, setOpen] = useState(false);
  const mounted = useMounted();
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  return (
    <div className="inv-top-actions">
      <Link href="/camera" className="pm-btn inv-camera-button">
        {I.camera}
        <span>Cameras</span>
      </Link>
      <div className="inv-action-menu" ref={ref}>
        <button
          type="button"
          className="pm-btn is-primary inv-action-trigger"
          aria-label="Inventory actions"
          aria-expanded={open}
          disabled={!mounted}
          onClick={() => setOpen((value) => !value)}
        >
          ＋
        </button>
        {open ? (
          <div className="inv-action-pop" role="menu">
            {canManage ? (
              <>
                <Link href="/inventory?view=all&add=1" className="inv-action-item" role="menuitem">
                  Add item
                </Link>
                <ListsMenu
                  rows={exportRows}
                  canImport
                  triggerLabel="Import or export"
                  triggerClassName="inv-action-item"
                />
              </>
            ) : null}
            <details className="inv-action-group">
              <summary>Count a room</summary>
              <div className="inv-action-room-list">
                {rooms.map((room) => (
                  <Link key={room.id} href={`/locations/${room.id}?action=count`}>
                    {room.name}
                  </Link>
                ))}
              </div>
            </details>
            <details className="inv-action-group">
              <summary>Snap a shelf</summary>
              <div className="inv-action-room-list">
                {rooms.map((room) => (
                  <Link key={room.id} href={`/locations/${room.id}?action=snap`}>
                    {room.name}
                  </Link>
                ))}
              </div>
            </details>
            {canManage ? (
              <>
                <AddRoomButton
                  buildingId={null}
                  buildings={buildings}
                  label="Add room"
                  triggerClassName="inv-action-item"
                />
                <AddBuildingButton label="Add building" triggerClassName="inv-action-item" />
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
