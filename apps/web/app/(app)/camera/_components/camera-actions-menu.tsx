'use client';

import Link from 'next/link';
import { Settings2 } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { CameraHubModel } from '@/lib/cameras/camera-hub';
import { isBrowserCameraConnectionType } from '@/lib/cameras/connection-type';

type Camera = CameraHubModel['cameras'][number];

/**
 * The per-camera management menu. Every item maps to an existing endpoint:
 * pause rides `PATCH /api/cameras/[id]`, room moves use
 * `/api/ui/cameras/room` (set_room_camera), and "Remove camera" calls `DELETE /api/cameras/[id]`, which
 * discards any still-pending detections along with the camera.
 *
 * A legacy browser (webcam or phone) camera's only next step is removal. It gets
 * no pause or room controls, even in the
 * minutes after retirement when the hub may still read it as watching: nothing
 * they change could make it watch again, and a paused one would read as Retired
 * with no Resume. Argus refuses the same cameras.
 */
export function CameraActionsMenu({
  camera,
  assignableRooms,
  roomCount,
  helperSetupEnabled = true,
  workspace = false,
  busy,
  onChangeRoom,
  onTogglePause,
  onDelete,
}: {
  camera: Camera;
  assignableRooms: CameraHubModel['assignableRooms'];
  roomCount: number;
  helperSetupEnabled?: boolean;
  workspace?: boolean;
  busy: boolean;
  /** Opens the inline room picker on the row; the menu itself does not pick. */
  onChangeRoom: () => void;
  onTogglePause: () => void;
  onDelete: () => void;
}) {
  const paused = camera.state === 'paused';
  const browserCamera = isBrowserCameraConnectionType(camera.connectionType);
  const showSetupLinks = camera.rediscoverable && helperSetupEnabled;
  const showStartingStock =
    camera.rediscoverable && Boolean(camera.room) && (!workspace || camera.state === 'needs_setup');
  // A retired browser camera has none of these, so its menu needs one divider, not two.
  const hasSetupItems = !browserCamera || showSetupLinks || showStartingStock;
  return (
    // modal={false}: Radix's default engages RemoveScroll, which sets overflow:hidden
    // and a compensating padding on <body>. In this app shell that shifts the whole
    // page sideways and clips the cards the moment the menu opens. An actions menu has
    // no reason to lock scrolling.
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        className="pm-btn is-ghost cam-manage-btn"
        aria-label={`Manage ${camera.label}`}
        disabled={busy}
      >
        <Settings2 className="h-4 w-4" aria-hidden="true" />
        <span>Manage</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[13rem]">
        <DropdownMenuLabel className="text-ink-3">{camera.label}</DropdownMenuLabel>
        <DropdownMenuSeparator />

        {browserCamera ? null : assignableRooms.length > 0 ? (
          <DropdownMenuItem onSelect={onChangeRoom}>
            {camera.room ? 'Change room' : 'Assign a room'}
          </DropdownMenuItem>
        ) : (
          // The room list can add another destination when only the current
          // room or reserved rooms exist.
          <DropdownMenuItem asChild>
            <Link href="/locations">
              {roomCount === 0 ? 'Create a room to assign' : 'Manage rooms'}
            </Link>
          </DropdownMenuItem>
        )}

        {browserCamera || (workspace && paused) ? null : (
          <DropdownMenuItem onSelect={onTogglePause}>
            {paused ? 'Resume monitoring' : 'Pause monitoring'}
          </DropdownMenuItem>
        )}

        {showSetupLinks && !workspace ? (
          <DropdownMenuItem asChild>
            <Link href={`/camera/connect?edit_camera=${encodeURIComponent(camera.id)}`}>
              Edit watched area
            </Link>
          </DropdownMenuItem>
        ) : null}

        {showStartingStock ? (
          <DropdownMenuItem asChild>
            <Link href={`/camera/${camera.id}/starting-stock`}>Confirm starting stock</Link>
          </DropdownMenuItem>
        ) : null}

        {/* Credentials live in the helper's keychain on the site's own network, so the
            re-entry form can only run where the loopback bridge is reachable. This is
            the hub's signpost to it — before, a rotated camera password meant redoing
            setup with no hint that it was even possible. */}
        {showSetupLinks ? (
          <DropdownMenuItem asChild>
            <Link href="/camera/connect">Update camera login</Link>
          </DropdownMenuItem>
        ) : null}

        {hasSetupItems ? <DropdownMenuSeparator /> : null}
        {camera.pendingReviewCount > 0 ? (
          // A signpost, not a gate: removal below still works and discards these,
          // which its confirm dialog says in as many words.
          <DropdownMenuItem asChild>
            <Link href={`/inventory/review?camera=${encodeURIComponent(camera.id)}`}>
              Review {camera.pendingReviewCount}{' '}
              {camera.pendingReviewCount === 1 ? 'detection' : 'detections'}
            </Link>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          onSelect={onDelete}
          className="text-[var(--pm-err)] focus:text-[var(--pm-err)]"
        >
          Remove camera
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
