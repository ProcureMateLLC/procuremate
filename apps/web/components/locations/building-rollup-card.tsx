'use client';

import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { CameraTag, LastActivityCell, ParCoverage } from '@/components/locations/room-cells';
import { BuildingRollupHeader } from '@/components/locations/building-rollup-header';
import { RoomIllustration } from '@/components/locations/room-illustration';
import { StatusTag } from '@/components/design/status-tag';
import { displayPlaceName } from '@/lib/locations/display-name';
import {
  describeRoomStock,
  type BuildingRollup,
  type RoomRowData,
} from '@/lib/locations/room-overview';

export type { BuildingRollup } from '@/lib/locations/room-overview';

/** Rooms stay visible. Filtering never changes the counts used by building management. */
export function BuildingRollupCard({
  rollup,
  visibleRooms = rollup.rooms,
  canManage = false,
}: {
  rollup: BuildingRollup;
  visibleRooms?: RoomRowData[];
  canManage?: boolean;
}) {
  const buildingName = rollup.buildingName
    ? displayPlaceName(rollup.buildingName)
    : 'Unassigned building';
  return (
    <section className="loc-rollup" aria-label={buildingName}>
      <BuildingRollupHeader
        buildingId={rollup.buildingId}
        buildingName={rollup.buildingName}
        canManage={canManage}
        roomCount={rollup.rooms.length}
      />
      {rollup.rooms.length === 0 ? (
        <div className="loc-room-empty">
          No rooms yet
          {canManage ? ' — add one to start tracking stock here.' : '. Ask a manager to add one.'}
        </div>
      ) : (
        <div className="loc-room-grid">
          {visibleRooms.map((room) => {
            const stock = describeRoomStock(room);
            const name = displayPlaceName(room.name);
            return (
              <article className={`loc-room-card is-${stock.severity}`} key={room.id}>
                <Link
                  href={`/locations/${room.id}`}
                  className="loc-room-link"
                  aria-label={`Open room: ${name}, ${buildingName}`}
                >
                  <div className="loc-room-main">
                    <RoomIllustration name={room.name} />
                    <div className="loc-room-copy">
                      <h3>{name}</h3>
                      <p>
                        {room.itemCount} {room.itemCount === 1 ? 'item' : 'items'}
                      </p>
                      <StatusTag severity={stock.severity} label={stock.label} />
                    </div>
                  </div>
                  <div className="loc-room-open">
                    <span>{stock.hint}</span>
                    <span className="loc-open-label">
                      Open room <ArrowRight size={17} aria-hidden />
                    </span>
                  </div>
                </Link>
                <div className="loc-room-details">
                  <span className="loc-room-targets">
                    Targets <ParCoverage set={room.parSet} total={room.parTotal} />
                  </span>
                  <CameraTag
                    live={room.cameraLive}
                    lastSeenAt={room.cameraLastSeenAt}
                    retired={room.cameraRetired}
                    canManage={canManage}
                    roomName={name}
                    setupHref={
                      canManage && !room.cameraLive && room.cameraLastSeenAt === null
                        ? `/camera/connect?room=${room.id}&roomName=${encodeURIComponent(room.name)}`
                        : null
                    }
                  />
                  <span className="loc-room-activity">
                    <LastActivityCell
                      activity={room.lastActivity}
                      unavailable={room.lastActivityUnavailable}
                    />
                  </span>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
