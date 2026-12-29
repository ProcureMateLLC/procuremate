'use client';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FACILITY_TYPES } from '@/lib/onboarding/facility-types';

/**
 * Location Spec v1 §3 rebuild — Step 1 of the guided onboarding flow: facility
 * type (chips) + name. The daily-volume / par-config question that used to
 * live here moved out (Task 13) — it belongs later, once buildings and rooms
 * exist to attach a target to.
 */
export function StepIdentity({
  facilityTypeId,
  facilityName,
  onPickType,
  onName,
  canContinue,
  onContinue,
}: {
  facilityTypeId: string | null;
  facilityName: string;
  onPickType: (id: string) => void;
  onName: (v: string) => void;
  canContinue: boolean;
  onContinue: () => void;
}) {
  return (
    <div className="space-y-7">
      <div className="space-y-3">
        <label className="block text-body-sm font-semibold text-navy">
          What kind of business do you run?
        </label>
        <div className="flex flex-wrap gap-2">
          {FACILITY_TYPES.map((t) => {
            const active = t.id === facilityTypeId;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => onPickType(t.id)}
                aria-pressed={active}
                className={
                  'rounded-full border px-4 py-2 text-body-sm font-medium transition-colors ' +
                  (active
                    ? 'border-aqua bg-aqua/10 text-navy'
                    : 'border-navy-10 bg-white text-navy-60 hover:border-aqua/60 hover:text-navy')
                }
              >
                {t.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="space-y-2">
        <label htmlFor="facility-name" className="block text-body-sm font-semibold text-navy">
          Business name
        </label>
        <Input
          id="facility-name"
          value={facilityName}
          onChange={(e) => onName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && canContinue) onContinue();
          }}
          placeholder="e.g. Main Street Bagels"
          autoComplete="organization"
        />
      </div>

      <div className="flex justify-end">
        <Button onClick={onContinue} disabled={!canContinue}>
          Continue
        </Button>
      </div>
    </div>
  );
}
