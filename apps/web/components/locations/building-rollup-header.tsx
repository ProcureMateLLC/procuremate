'use client';

/** Building summary plus the manager-only actions that belong to it. */

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Building2, Pencil, Trash2 } from 'lucide-react';
import { useToast } from '@/components/ui/toast';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { AddRoomButton } from '@/components/locations/add-room-button';
import { displayPlaceName } from '@/lib/locations/display-name';

export function BuildingRollupHeader({
  buildingId,
  buildingName,
  canManage,
  roomCount,
}: {
  buildingId: string | null;
  buildingName: string | null;
  canManage: boolean;
  roomCount: number;
}) {
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(buildingName ?? '');
  const [busy, setBusy] = useState(false);
  // Only real buildings can be renamed/deleted/added-to.
  const manageable = canManage && buildingId != null;

  async function rename() {
    const trimmed = draft.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/buildings/${buildingId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
        toast.error(body?.error?.message ?? 'Something went wrong.');
        return;
      }
      setEditing(false);
      toast.success('Renamed');
      router.refresh();
    } catch {
      toast.error('Network error — please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (busy) return;
    if (roomCount > 0) {
      toast.error(
        `Move or delete this location's ${roomCount} room${roomCount === 1 ? '' : 's'} first.`,
      );
      return;
    }
    const ok = await confirm({
      title: `Delete ${buildingName ?? 'this building'}?`,
      description: 'This removes the building. You can add it again later.',
      confirmLabel: 'Delete',
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/buildings/${buildingId}`, { method: 'DELETE' });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
        toast.error(body?.error?.message ?? 'Something went wrong.');
        return;
      }
      toast.success('Building deleted');
      router.refresh();
    } catch {
      toast.error('Network error — please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="loc-rollup-head">
      {editing ? (
        <input
          autoFocus
          className="loc-input loc-rollup-input"
          value={draft}
          maxLength={120}
          disabled={busy}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void rename();
            if (e.key === 'Escape') setEditing(false);
          }}
        />
      ) : (
        <div className="loc-building-title">
          <span className="loc-building-icon">
            <Building2 size={23} aria-hidden />
          </span>
          <div>
            <h2 className="loc-rollup-name">
              {buildingName ? displayPlaceName(buildingName) : 'Unassigned building'}
            </h2>
            <span className="loc-building-count">
              {roomCount} {roomCount === 1 ? 'room' : 'rooms'}
            </span>
          </div>
        </div>
      )}
      <div className="loc-rollup-tools">
        {manageable &&
          (editing ? (
            <>
              <button
                type="button"
                className="pm-btn is-sm is-primary"
                disabled={busy || draft.trim() === ''}
                onClick={() => void rename()}
              >
                Save
              </button>
              <button
                type="button"
                className="pm-btn is-sm is-ghost"
                disabled={busy}
                onClick={() => setEditing(false)}
              >
                Cancel
              </button>
            </>
          ) : (
            <>
              <AddRoomButton
                buildingId={buildingId}
                label="＋ Add room"
                triggerClassName="pm-btn is-sm is-ghost"
              />
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="pm-btn is-sm is-ghost"
                    aria-label={`Edit ${buildingName ?? 'building'}`}
                    disabled={busy}
                  >
                    <Pencil className="h-4 w-4" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    sideOffset={4}
                    align="end"
                    className="z-50 min-w-[160px] rounded-md border border-[var(--pm-line)] bg-[var(--pm-elev)] p-1 shadow-lg"
                  >
                    <DropdownMenu.Item
                      onSelect={() => {
                        setDraft(buildingName ?? '');
                        setEditing(true);
                      }}
                      className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs text-ink outline-none focus:bg-[var(--pm-line-soft)]"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      Rename
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      onSelect={() => void remove()}
                      className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs text-[var(--pm-err)] outline-none focus:bg-[var(--pm-err-bg)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Delete
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </>
          ))}
      </div>
    </div>
  );
}
