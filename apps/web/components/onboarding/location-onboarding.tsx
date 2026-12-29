'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { ConnectCameraCallout } from '@/components/camera/connect-camera-callout';
import type { CameraOffer, OnboardingReading } from '@/lib/camera/setup-access';
import { OnboardingShell } from './shell';
import { StepIdentity } from './step-identity';
import { StepBuildings, type BuildingRow } from './step-buildings';
import { StepRooms } from './step-rooms';
import { StepItems } from './step-items';
import { areaNounFor, defaultAreaFor, getFacilityType } from '@/lib/onboarding/facility-types';
import { applyPendingRooms, buildConfirmBuildings } from '@/lib/onboarding/structure';
import { BILLING_PLANS, type BillingPlanId } from '@/lib/billing/pricing';
import { GmailMailbox } from '@/components/settings/gmail-mailbox';

const STEPS = [
  { key: 'identity', label: 'Business' },
  { key: 'rooms', label: 'First area' },
  { key: 'items', label: 'Next step' },
];

/** Reuse the existing structure transaction and capture/review engine. */
type Phase = 'identity' | 'buildings' | 'rooms' | 'items' | 'camera';

const draftSchema = z.object({
  facilityTypeId: z.string().nullable(),
  facilityName: z.string(),
  buildings: z
    .array(z.object({ id: z.string(), name: z.string() }))
    .min(1)
    .max(100),
  roomsByBuilding: z.record(z.string(), z.array(z.string())),
  advancedStructure: z.boolean(),
});

interface OrgReady {
  rooms: { id: string; name: string; buildingName?: string }[];
}

export function LocationOnboarding({
  hasPaymentMethod,
  draftKey,
  camera,
  selectedPlan,
}: {
  hasPaymentMethod: boolean;
  draftKey?: string;
  /**
   * The server's camera offer for this person (`resolveCameraOffer`) and whether
   * that camera would be read (`resolveOnboardingReading`).
   */
  camera: { offer: CameraOffer; trialOnly: boolean; reading: OnboardingReading };
  selectedPlan?: BillingPlanId;
}) {
  const [advancedStructure, setAdvancedStructure] = useState(false);
  const [phase, setPhase] = useState<Phase>('identity');
  const [facilityTypeId, setFacilityTypeId] = useState<string | null>(null);
  const [facilityName, setFacilityName] = useState('');
  const [buildings, setBuildings] = useState<BuildingRow[]>(() => [
    { id: crypto.randomUUID(), name: 'Main building' },
  ]);
  const [roomsByBuilding, setRoomsByBuilding] = useState<Record<string, string[]>>({});
  const [orgReady, setOrgReady] = useState<OrgReady | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Synchronous twin of `submitting`: two clicks in one tick both read the old
  // state, and only one confirm may leave this page.
  const committing = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [failedBuildings, setFailedBuildings] = useState<string[]>([]);

  const [draftLoaded, setDraftLoaded] = useState(false);
  useEffect(() => {
    if (draftKey) {
      try {
        const parsed = draftSchema.safeParse(
          JSON.parse(sessionStorage.getItem(draftKey) ?? 'null'),
        );
        if (parsed.success) {
          const draft = parsed.data;
          // Restoring this user's session draft is an external-store synchronization.
          /* eslint-disable react-hooks/set-state-in-effect */
          setFacilityTypeId(draft.facilityTypeId);
          setFacilityName(draft.facilityName);
          setBuildings(draft.buildings);
          setRoomsByBuilding(draft.roomsByBuilding);
          setAdvancedStructure(draft.advancedStructure);
          /* eslint-enable react-hooks/set-state-in-effect */
        }
      } catch {
        /* Storage is optional; the existing transaction remains authoritative. */
      }
    }

    setDraftLoaded(true);
  }, [draftKey]);
  useEffect(() => {
    if (!draftKey || !draftLoaded || orgReady) return;
    try {
      sessionStorage.setItem(
        draftKey,
        JSON.stringify({
          facilityTypeId,
          facilityName,
          buildings,
          roomsByBuilding,
          advancedStructure,
        }),
      );
    } catch {
      /* A blocked/full browser store must not prevent setup. */
    }
  }, [
    draftKey,
    draftLoaded,
    orgReady,
    facilityTypeId,
    facilityName,
    buildings,
    roomsByBuilding,
    advancedStructure,
  ]);

  const facilityType = facilityTypeId ? getFacilityType(facilityTypeId) : undefined;
  const areaNoun = areaNounFor(facilityType);
  const canContinueIdentity = Boolean(facilityTypeId) && facilityName.trim().length > 0;
  const createdRooms = orgReady?.rooms ?? [];

  // Every edit to the building list (rename, add, remove) runs through here so
  // `roomsByBuilding` never carries rooms for a building id that no longer
  // exists. A rename keeps the same id, so its rooms are untouched — only a
  // removed building's entry is dropped.
  function handleBuildingsChange(next: BuildingRow[]) {
    setBuildings(next);
    setRoomsByBuilding((prev) => {
      const ids = new Set(next.map((b) => b.id));
      const pruned: Record<string, string[]> = {};
      for (const [id, rooms] of Object.entries(prev)) {
        if (ids.has(id)) pruned[id] = rooms;
      }
      return pruned;
    });
  }

  function toggleRoom(buildingId: string, room: string) {
    setRoomsByBuilding((prev) => {
      const current = prev[buildingId] ?? [];
      const exists = current.some((r) => r.toLowerCase() === room.toLowerCase());
      const next = exists
        ? current.filter((r) => r.toLowerCase() !== room.toLowerCase())
        : advancedStructure
          ? [...current, room]
          : [room];
      return { ...prev, [buildingId]: next };
    });
  }

  function addCustomRoom(buildingId: string, room: string) {
    setRoomsByBuilding((prev) =>
      applyPendingRooms(prev, { [buildingId]: room }, advancedStructure),
    );
  }

  // Continue on the rooms step: a name typed but never added still counts,
  // so it is applied to the very rooms this commit sends.
  function continueFromRooms(pending: Record<string, string>) {
    const rooms = applyPendingRooms(roomsByBuilding, pending, advancedStructure);
    setRoomsByBuilding(rooms);
    void commit(rooms);
  }

  async function commit(rooms: Record<string, string[]>) {
    if (committing.current || !facilityType) return;
    committing.current = true;
    setSubmitting(true);
    setError(null);
    setFailedBuildings([]);
    try {
      const res = await fetch('/api/onboarding/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          facilityName: facilityName.trim(),
          facilityTypeId: facilityType.id,
          // A building left without a room gets the type's neutral default
          // area, which the rooms step named before this commit (PM-638).
          buildings: buildConfirmBuildings(buildings, rooms, defaultAreaFor(facilityType)),
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: {
          organizationId: string;
          failedBuildings?: string[];
          createdRooms?: { id: string; name: string; buildingName?: string }[];
        };
        error?: { message?: string };
      } | null;
      if (!res.ok || !body?.ok) {
        setError(body?.error?.message ?? 'Could not set up your workspace. Try again.');
        committing.current = false;
        setSubmitting(false);
        return;
      }
      if (body.data?.failedBuildings && body.data.failedBuildings.length > 0) {
        setFailedBuildings(body.data.failedBuildings);
      }
      // The confirm response already knows every room it just created (or,
      // on a retry after a lost response, the rooms that already exist) —
      // hand them straight to the item step. A prior version re-fetched
      // /api/locations here, which raced the transaction it was reading back
      // and regularly returned an empty room list.
      setOrgReady({ rooms: body.data?.createdRooms ?? [] });
      try {
        if (draftKey) sessionStorage.removeItem(draftKey);
      } catch {
        /* optional cache */
      }
      setSubmitting(false);
      setPhase('camera');
    } catch {
      setError('Network error. Try again.');
      committing.current = false;
      setSubmitting(false);
    }
  }

  if (phase === 'camera') {
    // Camera-first only when this person can set a camera up today; otherwise
    // products lead and the camera step says why it waits (PM-640).
    const cameraFirst = camera.offer === 'connect';
    // A camera step that already asks for billing carries the selected plan, so
    // there is one billing action, not two.
    const billingStep = camera.offer === 'plan_required' || camera.offer === 'over_allowance';
    const planHref = selectedPlan ? `/settings?tab=billing&plan=${selectedPlan}` : undefined;
    const cameraStep = (
      <ConnectCameraCallout
        offer={camera.offer}
        trialOnly={camera.trialOnly}
        reading={camera.reading}
        billingHref={planHref}
      />
    );
    const productsStep = (
      <>
        <Button variant={cameraFirst ? 'secondary' : 'default'} onClick={() => setPhase('items')}>
          Add your first products
        </Button>
        <p className="text-body-sm text-navy-60">
          You can skip inventory and return from Inventory. Confirm opening counts yourself; review
          suggested targets later with “Set target levels” in Inventory.
        </p>
      </>
    );
    return (
      <OnboardingShell eyebrow="Continue setup" headline="Workspace created">
        <div className="flex flex-col gap-5 p-6 sm:p-8">
          <p className="text-body text-navy-60">
            <span className="font-semibold text-navy">{facilityName.trim()}</span> is set up.
            {failedBuildings.length > 0 && (
              <>
                {' '}
                <span className="text-destructive">
                  We couldn&apos;t finish setting up: {failedBuildings.join(', ')}. Check{' '}
                  {failedBuildings.length === 1 ? 'it' : 'them'} in Locations.
                </span>
              </>
            )}
          </p>
          {cameraFirst ? cameraStep : productsStep}
          {cameraFirst ? productsStep : cameraStep}
          <GmailMailbox optional />
          {selectedPlan && (
            <p className="text-body text-navy-60">
              You selected {BILLING_PLANS[selectedPlan].name}. Review your plan and payment terms
              when you&apos;re ready.
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-3">
            <Button asChild variant="secondary">
              <Link href="/dashboard">Go to dashboard</Link>
            </Button>
            {selectedPlan && planHref && !billingStep && (
              <Button asChild variant="secondary">
                <Link href={planHref}>Review {BILLING_PLANS[selectedPlan].name} plan</Link>
              </Button>
            )}
          </div>
        </div>
      </OnboardingShell>
    );
  }

  const currentStep = phase === 'identity' ? 1 : phase === 'buildings' || phase === 'rooms' ? 2 : 3;
  const headline =
    phase === 'identity'
      ? 'Tell us about your business'
      : phase === 'buildings'
        ? 'Set up your buildings'
        : phase === 'rooms'
          ? !facilityType
            ? 'Choose your first monitoring area'
            : advancedStructure
              ? `Choose your ${areaNoun}s`
              : `Choose your first ${areaNoun}`
          : 'Show us what you stock';

  return (
    <OnboardingShell
      currentStep={currentStep}
      steps={STEPS}
      eyebrow="Set up your workspace"
      headline={headline}
    >
      {/* Key on `phase` so each step remounts and replays the entrance
          animation, giving the flow a smooth slide-and-fade between stages.
          Honors reduced-motion via the motion-reduce variant. */}
      <div
        key={phase}
        className="p-6 duration-300 animate-in fade-in slide-in-from-right-4 motion-reduce:animate-none sm:p-8"
      >
        {phase === 'identity' && (
          <StepIdentity
            facilityTypeId={facilityTypeId}
            facilityName={facilityName}
            onPickType={setFacilityTypeId}
            onName={setFacilityName}
            canContinue={canContinueIdentity}
            onContinue={() => {
              // One site silently becomes one building named after the
              // business. Once someone set buildings up by hand, their names
              // are theirs: never overwrite them on the way back through.
              if (advancedStructure) {
                setPhase('buildings');
                return;
              }
              setBuildings((previous) =>
                previous.length === 1 ? [{ ...previous[0]!, name: facilityName.trim() }] : previous,
              );
              setPhase('rooms');
            }}
          />
        )}

        {phase === 'buildings' && (
          <StepBuildings
            buildings={buildings}
            onChange={handleBuildingsChange}
            onBack={() => setPhase('identity')}
            onContinue={() => setPhase('rooms')}
          />
        )}

        {phase === 'rooms' && (
          <>
            {!advancedStructure && (
              <p className="mb-4 text-body-sm text-navy-60">
                More than one building?{' '}
                <button
                  type="button"
                  className="underline"
                  onClick={() => {
                    setAdvancedStructure(true);
                    setPhase('buildings');
                  }}
                >
                  Set up multiple buildings
                </button>
                . More than one site?{' '}
                <a
                  className="underline"
                  href="mailto:support@procuremateai.com?subject=Assisted%20setup"
                >
                  Email us for assisted setup
                </a>
                .
              </p>
            )}
            <StepRooms
              buildings={buildings}
              roomsByBuilding={roomsByBuilding}
              suggestions={facilityType?.locationSuggestions ?? []}
              areaNoun={areaNoun}
              defaultArea={defaultAreaFor(facilityType)}
              multiple={advancedStructure}
              busy={submitting}
              onToggle={toggleRoom}
              onAddCustom={addCustomRoom}
              // The simple flow never showed the buildings list, so Back
              // returns to the step the person actually came from.
              onBack={() => setPhase(advancedStructure ? 'buildings' : 'identity')}
              onContinue={continueFromRooms}
            />
          </>
        )}

        {phase === 'items' &&
          (createdRooms.length > 0 ? (
            <StepItems
              rooms={createdRooms}
              hasPaymentMethod={hasPaymentMethod}
              onDone={() => setPhase('camera')}
            />
          ) : (
            <NoRoomsFallback onContinue={() => setPhase('camera')} />
          ))}
      </div>

      {error && (
        <p className="px-6 pb-6 text-body-sm text-destructive sm:px-8" role="alert">
          {error}
        </p>
      )}
    </OnboardingShell>
  );
}

/**
 * The commit always creates at least one room per building (an empty
 * building gets its default area, and the server rejects a roomless one) and
 * the confirm response hands them back directly, so `createdRooms` should
 * never actually be empty here. It stays as a last-resort guard in case the
 * server-side room readback itself failed (see commit-load.ts) — rare, not a
 * real "no rooms" state. Rather than render StepItems with nothing to iterate
 * on (a dead end), skip straight past it; the operator can add items from
 * Inventory once they land on the dashboard.
 */
function NoRoomsFallback({ onContinue }: { onContinue: () => void }) {
  return (
    <div className="space-y-6">
      <p className="text-body-sm text-navy-60">
        We couldn&apos;t load your rooms just now. You can add items once you&apos;re in — head to
        Inventory from the dashboard.
      </p>
      <div className="flex justify-end">
        <Button onClick={onContinue}>Continue</Button>
      </div>
    </div>
  );
}
