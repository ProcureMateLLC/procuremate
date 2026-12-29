'use client';

import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export interface BuildingRow {
  /** Stable client-side id, independent of the (editable) name. Lets rooms
   *  stay attached to a building across a rename — see StepRooms/router. */
  id: string;
  name: string;
}

const DUPLICATE_ERROR_ID = 'buildings-duplicate-error';
const BLANK_ERROR_ID = 'buildings-blank-error';

/**
 * The optional multi-building step of the guided onboarding flow. A
 * controlled list of buildings; the caller owns the state (`buildings`) and
 * this component only reports edits via `onChange`.
 *
 * The server's `create_building` RPC rejects duplicate names within an org,
 * so a blank or duplicate name is a real error — but only once the person has
 * tried to move on (PM-638: no red error before an attempted submission).
 * Until then an empty row is just a row being filled in. A message appears
 * after a Continue attempt, or for a row the person edited and then left;
 * Continue stays clickable so the attempt itself can reveal what's wrong, and
 * focus moves to the first row that needs fixing.
 */
export function StepBuildings({
  buildings,
  onChange,
  onBack,
  onContinue,
}: {
  buildings: BuildingRow[];
  onChange: (next: BuildingRow[]) => void;
  onBack: () => void;
  onContinue: () => void;
}) {
  const [attempted, setAttempted] = useState(false);
  // Rows the person typed in and then left. Only these can show an error
  // before a Continue attempt.
  const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set());
  const [edited, setEdited] = useState<ReadonlySet<string>>(() => new Set());
  const inputs = useRef(new Map<string, HTMLInputElement>());

  const lowered = buildings.map((b) => b.name.trim().toLowerCase());
  const counts = new Map<string, number>();
  for (const name of lowered) counts.set(name, (counts.get(name) ?? 0) + 1);
  const isBlank = (index: number) => lowered[index] === '';
  const isDuplicate = (index: number) =>
    lowered[index] !== '' && (counts.get(lowered[index]!) ?? 0) > 1;
  const visible = (id: string) => attempted || touched.has(id);

  const badIndexes = buildings.flatMap((_, i) => (isBlank(i) || isDuplicate(i) ? [i] : []));
  const shownDuplicate = buildings.some((b, i) => isDuplicate(i) && visible(b.id));
  const shownBlank = buildings.some((b, i) => isBlank(i) && visible(b.id));

  // Duplicate takes priority when both are true — it's the more specific,
  // more actionable message (the blank one doesn't say which row to look at).
  const describedBy = shownDuplicate ? DUPLICATE_ERROR_ID : shownBlank ? BLANK_ERROR_ID : undefined;

  function handleContinue() {
    if (buildings.length > 0 && badIndexes.length === 0) {
      onContinue();
      return;
    }
    setAttempted(true);
    const first = buildings[badIndexes[0] ?? 0];
    if (first) inputs.current.get(first.id)?.focus();
  }

  return (
    <div className="space-y-6">
      <div className="space-y-2 text-body-sm text-navy-60">
        <p>
          A building is one structure. Rooms are the stock areas inside it — you pick those next.
        </p>
        <p>
          Have more than one site? Add each site&apos;s buildings here and name its buildings by
          site (for example “Brooklyn – North wing”), or{' '}
          <a className="underline" href="mailto:support@procuremateai.com?subject=Assisted%20setup">
            email us
          </a>{' '}
          and we&apos;ll set them up with you.
        </p>
      </div>

      <div className="space-y-2">
        {buildings.map((building, index) => {
          const invalid = (isBlank(index) || isDuplicate(index)) && visible(building.id);
          return (
            <div key={building.id} className="flex gap-2">
              <Input
                ref={(node) => {
                  if (node) inputs.current.set(building.id, node);
                  else inputs.current.delete(building.id);
                }}
                value={building.name}
                aria-label={`Building ${index + 1} name`}
                aria-invalid={invalid || undefined}
                aria-describedby={invalid ? describedBy : undefined}
                placeholder="e.g. Main building"
                onChange={(e) => {
                  setEdited((prev) => new Set(prev).add(building.id));
                  onChange(
                    buildings.map((b) =>
                      b.id === building.id ? { ...b, name: e.target.value } : b,
                    ),
                  );
                }}
                onBlur={() => {
                  if (edited.has(building.id)) setTouched((prev) => new Set(prev).add(building.id));
                }}
              />
              {buildings.length > 1 && (
                <Button
                  variant="ghost"
                  aria-label={`Remove building ${index + 1}`}
                  onClick={() => onChange(buildings.filter((b) => b.id !== building.id))}
                >
                  Remove
                </Button>
              )}
            </div>
          );
        })}
      </div>

      <Button
        variant="outline"
        onClick={() => onChange([...buildings, { id: crypto.randomUUID(), name: '' }])}
      >
        + Add building
      </Button>

      {shownDuplicate && (
        <p id={DUPLICATE_ERROR_ID} className="text-body-sm text-destructive" role="alert">
          Two buildings already have that name — give each one a different name.
        </p>
      )}
      {!shownDuplicate && shownBlank && (
        <p id={BLANK_ERROR_ID} className="text-body-sm text-destructive" role="alert">
          Give every building a name before continuing.
        </p>
      )}

      <div className="flex items-center justify-between">
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
        <Button onClick={handleContinue} aria-describedby={describedBy}>
          Continue
        </Button>
      </div>
    </div>
  );
}
