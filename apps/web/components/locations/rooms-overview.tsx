'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { ArrowRight, Search } from 'lucide-react';
import { BuildingRollupCard } from '@/components/locations/building-rollup-card';
import { StatusTag } from '@/components/design/status-tag';
import { Input } from '@/components/ui/input';
import { displayPlaceName } from '@/lib/locations/display-name';
import { describeRoomStock, type BuildingRollup } from '@/lib/locations/room-overview';

export function RoomsOverview({
  rollups,
  canManage = false,
  children,
}: {
  rollups: BuildingRollup[];
  canManage?: boolean;
  children?: ReactNode;
}) {
  const params = useSearchParams();
  const query = params.get('roomQuery') ?? '';
  const attentionOnly = params.get('roomFilter') === 'attention';
  const building = params.get('building') ?? '';

  // Room-only filters do not use the item list's `q`, which filters stock reads.
  // Native history keeps these quick UI filters shareable without reloading the inventory.
  function updateFilters(nextQuery: string, nextAttention: boolean, nextBuilding = building) {
    const next = new URLSearchParams(params.toString());
    next.set('view', 'room');
    if (nextQuery) next.set('roomQuery', nextQuery);
    else next.delete('roomQuery');
    if (nextAttention) next.set('roomFilter', 'attention');
    else next.delete('roomFilter');
    if (nextBuilding) next.set('building', nextBuilding);
    else next.delete('building');
    window.history.replaceState(null, '', `/inventory?${next.toString()}`);
  }

  const scoped = building ? rollups.filter((r) => r.buildingId === building) : rollups;
  const rooms = scoped.flatMap((r) => r.rooms);
  const attention = rooms.filter((r) => describeRoomStock(r).needsAttention);
  const q = query.trim().toLowerCase();
  const filtered = q.length > 0 || attentionOnly;
  const visible = scoped
    .map((rollup) => ({
      rollup,
      rooms: rollup.rooms.filter(
        (room) =>
          (!attentionOnly || describeRoomStock(room).needsAttention) &&
          `${displayPlaceName(room.name)} ${rollup.buildingName ? displayPlaceName(rollup.buildingName) : 'Unassigned building'}`
            .toLowerCase()
            .includes(q),
      ),
    }))
    .filter(
      ({ rollup, rooms: matches }) =>
        matches.length > 0 ||
        (!attentionOnly &&
          rollup.rooms.length === 0 &&
          (!q || (rollup.buildingName ?? 'Unassigned building').toLowerCase().includes(q))),
    );
  const visibleCount = visible.reduce((sum, group) => sum + group.rooms.length, 0);

  return (
    <div className="loc-overview">
      {!filtered && attention.length > 0 ? (
        <section className="loc-attention" aria-labelledby="room-attention-title">
          <div className="loc-attention-heading">
            <h2 id="room-attention-title">
              {attention.length} {attention.length === 1 ? 'room needs' : 'rooms need'} attention
            </h2>
            <span>Quick links to your rooms</span>
          </div>
          <div className="loc-attention-links">
            {attention.slice(0, 4).map((room) => {
              const stock = describeRoomStock(room);
              const name = displayPlaceName(room.name);
              const buildingName = room.buildingName
                ? displayPlaceName(room.buildingName)
                : 'Unassigned building';
              return (
                <Link
                  key={room.id}
                  href={`/locations/${room.id}`}
                  className={`loc-attention-link is-${stock.severity}`}
                  aria-label={`Open room: ${name}, ${buildingName}`}
                >
                  <div>
                    <strong>{name}</strong>
                    <span className="loc-attention-location">{buildingName}</span>
                    <StatusTag severity={stock.severity} label={stock.label} />
                  </div>
                  <span className="loc-open-label">
                    Open room <ArrowRight size={17} aria-hidden />
                  </span>
                </Link>
              );
            })}
          </div>
          {attention.length > 4 ? (
            <button
              className="pm-btn is-ghost"
              type="button"
              onClick={() => updateFilters('', true)}
            >
              Show all {attention.length} rooms
            </button>
          ) : null}
        </section>
      ) : null}
      <section className="inv-room-overview" aria-labelledby="inventory-rooms-heading">
        <div className="inv-room-overview-head">
          <div>
            <h2 id="inventory-rooms-heading">
              {q ? 'Matching rooms' : attentionOnly ? 'Rooms needing attention' : 'All your rooms'}
            </h2>
            <p>{countLine(scoped.filter((r) => r.buildingId !== null).length, rooms.length)}</p>
          </div>
          {children}
        </div>
        <div className="loc-room-toolbar">
          <label className="loc-room-search">
            <Search size={18} aria-hidden />
            <Input
              type="search"
              aria-label="Find a room or building"
              placeholder="Find a room or building"
              value={query}
              onChange={(event) => updateFilters(event.target.value, attentionOnly)}
            />
          </label>
          <div className="loc-room-filters" role="group" aria-label="Filter rooms">
            <button
              type="button"
              aria-pressed={!attentionOnly}
              onClick={() => updateFilters(query, false)}
            >
              All rooms
            </button>
            <button
              type="button"
              aria-pressed={attentionOnly}
              onClick={() => updateFilters(query, true)}
            >
              Needs attention <span>{attention.length}</span>
            </button>
          </div>
          <span className="loc-room-results" role="status">
            Showing {visibleCount} {visibleCount === 1 ? 'room' : 'rooms'}
          </span>
        </div>
        {building ? (
          <button
            className="pm-btn is-ghost loc-building-reset"
            type="button"
            onClick={() => updateFilters(query, attentionOnly, '')}
          >
            Show all buildings
          </button>
        ) : null}
        {visible.length > 0 ? (
          <div className="inv-room-rollups">
            {visible.map(({ rollup, rooms: matches }) => (
              <BuildingRollupCard
                key={rollup.key}
                rollup={rollup}
                visibleRooms={matches}
                canManage={canManage}
              />
            ))}
          </div>
        ) : (
          <div className="pm-card inv-room-empty">
            <strong>{filtered || building ? 'No rooms found' : 'No buildings yet'}</strong>
            <span>
              {filtered || building
                ? 'Try another name or clear your filters.'
                : canManage
                  ? 'Add a building, then add its rooms to start tracking stock.'
                  : 'Ask a manager to add a building and its rooms.'}
            </span>
            {filtered || building ? (
              <button type="button" className="pm-btn" onClick={() => updateFilters('', false, '')}>
                Clear filters
              </button>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}

/** "2 buildings · 1 room": each noun agrees with its own count. */
export function countLine(buildings: number, rooms: number): string {
  return `${buildings} ${buildings === 1 ? 'building' : 'buildings'} · ${rooms} ${rooms === 1 ? 'room' : 'rooms'}`;
}
