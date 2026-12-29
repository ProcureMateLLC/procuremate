'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { BuildingRow } from './step-buildings';

/**
 * The rooms step of the guided onboarding flow. Repeats the room-chip picker
 * once per building so every building gets its own room list; in the simple
 * one-building flow it is the "first stock area" screen.
 *
 * Rooms are keyed by the building's stable `id` (not its name) — see the
 * router's comment on `BuildingRow` — so renaming a building in the previous
 * step never loses the rooms already picked for it.
 *
 * Picking a room is not required (PM-638). A building left empty gets the
 * business type's neutral default area at commit (`buildConfirmBuildings`), and
 * a plain note under it says so before anything is created. Nothing here is an
 * error, so nothing is red and Continue is never blocked.
 *
 * A name typed into a building's field but never added with "Add" is not lost:
 * the typed text lives here, Continue hands it to the router
 * (`applyPendingRooms`), and the note under the building says what will happen
 * to it before the commit.
 */
export function StepRooms({
  buildings,
  roomsByBuilding,
  suggestions,
  areaNoun,
  defaultArea,
  multiple,
  busy = false,
  onToggle,
  onAddCustom,
  onBack,
  onContinue,
}: {
  buildings: BuildingRow[];
  roomsByBuilding: Record<string, string[]>;
  suggestions: string[];
  /** What a stock area is called in this business ('supply area'). */
  areaNoun: string;
  /** The neutral room a building gets when none is picked ('Main area'). */
  defaultArea: string;
  /** True in the multi-building flow, where a building can take several rooms. */
  multiple: boolean;
  /** The workspace is being created; Continue holds until it answers. */
  busy?: boolean;
  onToggle: (buildingId: string, room: string) => void;
  onAddCustom: (buildingId: string, room: string) => void;
  onBack: () => void;
  /** Called with each building's typed-but-not-added text (by building id). */
  onContinue: (pending: Record<string, string>) => void;
}) {
  const [pending, setPending] = useState<Record<string, string>>({});

  return (
    <div className="space-y-8">
      <p className="text-body-sm text-navy-60">
        {multiple
          ? `Pick the ${areaNoun}s in each building, or type your own.`
          : `Pick your first ${areaNoun}, or type your own.`}{' '}
        You can add more later in Locations.
      </p>

      {buildings.map((building) => (
        <BuildingRooms
          key={building.id}
          building={building}
          rooms={roomsByBuilding[building.id] ?? []}
          suggestions={suggestions}
          areaNoun={areaNoun}
          defaultArea={defaultArea}
          multiple={multiple}
          custom={pending[building.id] ?? ''}
          onCustomChange={(value) => setPending((prev) => ({ ...prev, [building.id]: value }))}
          onToggle={onToggle}
          onAddCustom={onAddCustom}
        />
      ))}

      <div className="flex items-center justify-between">
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
        <Button
          onClick={() => {
            onContinue(pending);
            setPending({});
          }}
          loading={busy}
          loadingLabel="Creating your workspace"
        >
          Continue
        </Button>
      </div>
    </div>
  );
}

/** What happens to this building's rooms on Continue, said before it happens. */
function roomNote({
  buildingName,
  rooms,
  typed,
  defaultArea,
  multiple,
}: {
  buildingName: string;
  rooms: string[];
  typed: string;
  defaultArea: string;
  multiple: boolean;
}): string | null {
  const alreadyThere = rooms.some((room) => room.toLowerCase() === typed.toLowerCase());
  if (rooms.length === 0) {
    return typed
      ? `We’ll add “${typed}” to ${buildingName} when you continue.`
      : `We’ll add “${defaultArea}” to ${buildingName}. Rename it any time in Locations.`;
  }
  if (!typed || alreadyThere) return null;
  return multiple
    ? `We’ll also add “${typed}” to ${buildingName} when you continue.`
    : `We’ll use “${typed}” instead when you continue.`;
}

function BuildingRooms({
  building,
  rooms,
  suggestions,
  areaNoun,
  defaultArea,
  multiple,
  custom,
  onCustomChange,
  onToggle,
  onAddCustom,
}: {
  building: BuildingRow;
  rooms: string[];
  suggestions: string[];
  areaNoun: string;
  defaultArea: string;
  multiple: boolean;
  /** Text typed into this building's field and not added yet. */
  custom: string;
  onCustomChange: (value: string) => void;
  onToggle: (buildingId: string, room: string) => void;
  onAddCustom: (buildingId: string, room: string) => void;
}) {
  const isSelected = (name: string) => rooms.some((r) => r.toLowerCase() === name.toLowerCase());
  const lowerSuggestions = new Set(suggestions.map((s) => s.toLowerCase()));
  const extras = rooms.filter((r) => !lowerSuggestions.has(r.toLowerCase()));
  const cards = [...suggestions, ...extras];
  const note = roomNote({
    buildingName: building.name,
    rooms,
    typed: custom.trim(),
    defaultArea,
    multiple,
  });

  function addCustom() {
    const name = custom.trim();
    if (!name) return;
    if (!isSelected(name)) onAddCustom(building.id, name);
    onCustomChange('');
  }

  return (
    <div className="space-y-3">
      <h3 className="text-body-sm font-semibold text-navy">{building.name}</h3>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {cards.map((name) => {
          const active = isSelected(name);
          return (
            <button
              key={name}
              type="button"
              onClick={() => onToggle(building.id, name)}
              aria-pressed={active}
              className={
                'flex items-center justify-between rounded-lg border px-4 py-3 text-left text-body-sm font-medium transition-colors ' +
                (active
                  ? 'border-aqua bg-aqua/10 text-navy'
                  : 'border-navy-10 bg-white text-navy-60 hover:border-aqua/60 hover:text-navy')
              }
            >
              <span className="inline-flex items-center gap-2">
                <PinIcon className={active ? 'text-aqua' : 'text-navy-40'} />
                {name}
              </span>
              <CheckCircle filled={active} />
            </button>
          );
        })}
      </div>

      <div className="flex gap-2">
        <Input
          value={custom}
          aria-label={`Add a ${areaNoun} to ${building.name}`}
          onChange={(e) => onCustomChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              addCustom();
            }
          }}
          placeholder={`Type a ${areaNoun} name…`}
        />
        <Button variant="outline" onClick={addCustom} disabled={!custom.trim()}>
          Add
        </Button>
      </div>

      {note && (
        <p className="text-body-sm text-navy-60" role="status">
          {note}
        </p>
      )}
    </div>
  );
}

/* -------------------------------- Icons -------------------------------- */

function PinIcon({ className }: { className?: string }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

function CheckCircle({ filled }: { filled: boolean }) {
  if (!filled) {
    return <span aria-hidden className="h-5 w-5 rounded-full border-2 border-navy-10" />;
  }
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="text-aqua"
      aria-hidden
    >
      <circle cx="12" cy="12" r="10" fill="currentColor" stroke="none" />
      <polyline points="8 12 11 15 16 9" stroke="white" />
    </svg>
  );
}
