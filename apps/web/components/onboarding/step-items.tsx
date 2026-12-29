'use client';

import { useRef, useState } from 'react';
import type { AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  createAuthedApi,
  type AddInventoryApi,
  type ParsedItem,
} from '@/components/inventory/add-inventory-api';
import { usePhotoItemCapture } from '@/components/inventory/use-photo-item-capture';
import { clearPhotoCount, countReviewTag } from '@/lib/onboarding/count-review';
import type { GapSuggestion } from '@/lib/onboarding/gaps';
import { photoBudget, type PhotoBudget } from '@/lib/onboarding/photo-budget';
import { roomLabel } from '@/lib/onboarding/structure';

/**
 * Location Spec v1 §3 rebuild — Step 4 of the guided onboarding flow: walk
 * every room the operator just created and turn a shelf photo (or a typed
 * description) into real stock.
 *
 * Parsing, downscaling, and the confirm call are NOT reimplemented here —
 * this step drives the same `usePhotoItemCapture` engine that
 * `add-item-sheet.tsx`'s `PhotoFlow` uses, so there is exactly one capture
 * engine in the codebase. Only the review-row markup differs, because
 * `/onboarding` renders outside the authenticated app shell and uses the
 * auth/marketing token set instead of `pm-*`/`ai-*` design.css classes.
 *
 * `StepItems` never navigates on its own (no `useRouter`) — it builds the
 * authed API against a router stub whose methods are never invoked, since
 * `confirmItems`/`photoParse`/`describeParse` don't touch navigation and this
 * step's own "done" signal is the `onDone` callback, not `api.onDone()`.
 */
/* eslint-disable @typescript-eslint/no-empty-function -- deliberate no-ops; see comment below */
const noopRouter: AppRouterInstance = {
  back() {},
  forward() {},
  refresh() {},
  push() {},
  replace() {},
  prefetch() {},
};
/* eslint-enable @typescript-eslint/no-empty-function */

export function StepItems({
  rooms,
  hasPaymentMethod,
  initialPhotosUsed = 0,
  onDone,
}: {
  /** Each room with its building, so same-named default areas stay distinct. */
  rooms: { id: string; name: string; buildingName?: string }[];
  hasPaymentMethod: boolean;
  /** Photos already parsed earlier in this onboarding run (shared across rooms). */
  initialPhotosUsed?: number;
  onDone: (totalItemsSaved: number) => void;
}) {
  const [api] = useState(() => createAuthedApi(noopRouter, '/inventory'));
  const [roomIndex, setRoomIndex] = useState(0);
  const [photosUsed, setPhotosUsed] = useState(initialPhotosUsed);
  const [savedCount, setSavedCount] = useState(0);

  const room = rooms[roomIndex];
  const isLast = roomIndex === rooms.length - 1;
  const budget = photoBudget({ hasPaymentMethod, photosUsed });

  if (!room) return null; // defensive — the router always hands at least one room

  // Shared by "save" and "skip": records what this room contributed, then
  // either moves on or — on the very last room — finishes (or blocks, if the
  // whole org would end onboarding with nothing stocked).
  function advance(savedThisRoom: number) {
    const total = savedCount + savedThisRoom;
    setSavedCount(total);
    if (isLast) {
      onDone(total);
      return;
    }
    setRoomIndex((i) => i + 1);
  }

  return (
    <div className="space-y-6">
      <div>
        <p className="text-tiny font-semibold uppercase tracking-wide text-navy-40">
          {roomIndex + 1} of {rooms.length}
        </p>
        <h2 className="text-body font-semibold text-navy">{roomLabel(room, rooms)}</h2>
      </div>

      {/*
       * Keyed by room id: a fresh `RoomCapture` (and the `usePhotoItemCapture`
       * hook instance inside it) mounts for every room. This is the structural
       * fix for a cross-room leak — if an operator starts a photo parse in
       * room A and skips before it resolves, the resolution lands in room A's
       * now-unmounted hook instance, never in room B's. Filtering late results
       * after the fact would only patch one path; a stale request landing in
       * an unmounted tree can't touch the next room's state at all.
       */}
      <RoomCapture
        key={room.id}
        room={room}
        api={api}
        budget={budget}
        onPhotosUsed={(n) => setPhotosUsed((prev) => prev + n)}
        onAdvance={advance}
      />
    </div>
  );
}

/**
 * Exported (not just used internally) so the cross-room isolation fix can be
 * tested directly: a test can mount this for one room, start a parse, then
 * remount it for a different room the same way `StepItems` does via
 * `key={room.id}`, and confirm a late resolution from the first mount can't
 * reach the second. See `__tests__/step-items.test.tsx`.
 */
export function RoomCapture({
  room,
  api,
  budget,
  onPhotosUsed,
  onAdvance,
}: {
  room: { id: string; name: string };
  api: AddInventoryApi;
  budget: PhotoBudget;
  onPhotosUsed: (n: number) => void;
  onAdvance: (savedThisRoom: number) => void;
}) {
  const capture = usePhotoItemCapture(api);
  const fileRef = useRef<HTMLInputElement>(null);
  const [gaps, setGaps] = useState<GapSuggestion[]>([]);
  const [gapStatus, setGapStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  const [typing, setTyping] = useState(false);
  const [message, setMessage] = useState('');
  const [countsConfirmed, setCountsConfirmed] = useState(false);
  const [photoNotice, setPhotoNotice] = useState<string | null>(null);

  async function suggestMissing() {
    setGapStatus('loading');
    try {
      const response = await fetch('/api/onboarding/gaps');
      const result = (await response.json()) as { ok?: boolean; data?: { gaps?: GapSuggestion[] } };
      if (!response.ok || !result.ok) throw new Error('Suggestions unavailable');
      setGaps(result.data?.gaps ?? []);
      setGapStatus('loaded');
    } catch {
      setGapStatus('error');
    }
  }

  async function handlePhotoPick(files: File[]) {
    if (files.length === 0) return;
    const capped = files.slice(0, budget.perRoom);
    setPhotoNotice(
      files.length > capped.length
        ? `Read the first ${capped.length} photo${capped.length === 1 ? '' : 's'} — the other ${
            files.length - capped.length
          } weren't included. Upload those next.`
        : null,
    );
    if (capped.length === 0) return;
    setCountsConfirmed(false);
    onPhotosUsed(capped.length);
    await capture.parsePhotos(capped);
  }

  async function handleTypeSubmit() {
    if (!message.trim()) return;
    setCountsConfirmed(false);
    await capture.parseText(message);
    setMessage('');
  }

  async function handleSave() {
    try {
      if (!countsConfirmed) return;
      const count = await capture.commit(room.id);
      onAdvance(count);
    } catch {
      // capture.error already carries the message — stay on this room.
    }
  }

  function skipRoom() {
    onAdvance(0);
  }

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        {budget.exhausted ? (
          <p className="text-body-sm text-navy-60">
            Photo scanning is limited until you add a card. You can still type your items in.
          </p>
        ) : (
          <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-navy-10 bg-white px-4 py-8 text-center">
            <span className="text-body-sm font-medium text-navy">Snap a photo of the shelf</span>
            <span className="text-tiny text-navy-60">
              Up to {budget.perRoom} photo{budget.perRoom === 1 ? '' : 's'}
            </span>
            <Button
              type="button"
              variant="outline"
              onClick={() => fileRef.current?.click()}
              disabled={capture.busy}
            >
              {capture.busy ? 'Reading…' : 'Upload photos'}
            </Button>
            <input
              ref={fileRef}
              aria-label="Upload shelf photos"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              className="hidden"
              onChange={(e) => {
                const files = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = '';
                void handlePhotoPick(files);
              }}
            />
          </div>
        )}

        {photoNotice && (
          <p role="status" className="text-body-sm text-navy-60">
            {photoNotice}
          </p>
        )}

        {typing ? (
          <div className="space-y-2">
            <textarea
              aria-label="Describe your items"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={3}
              placeholder="e.g. 4 cases of water, 2 boxes of masks"
              className="w-full rounded-md border border-navy-10 bg-white p-3 text-body-sm text-navy placeholder:text-navy-40 focus-visible:border-aqua focus-visible:outline-none"
            />
            <Button
              variant="outline"
              onClick={() => void handleTypeSubmit()}
              disabled={!message.trim() || capture.busy}
            >
              {capture.busy ? 'Reading…' : 'Add items'}
            </Button>
          </div>
        ) : (
          <Button variant="outline" onClick={() => setTyping(true)}>
            Type your items instead
          </Button>
        )}

        {capture.error && (
          <p role="alert" className="text-body-sm text-destructive">
            {capture.error}
          </p>
        )}
      </div>

      <div className="space-y-2">
        <Button
          variant="ghost"
          disabled={gapStatus === 'loading' || capture.busy}
          onClick={() => void suggestMissing()}
        >
          Anything we missed? Suggest common items
        </Button>
        {gapStatus === 'error' && (
          <p role="status" className="text-body-sm text-navy-60">
            Suggestions are unavailable. You can still add missing items manually.
          </p>
        )}
        {gapStatus === 'loaded' && (
          <p className="text-body-sm text-navy-60">
            Suggestions are examples, not proof of what is on your shelves. Add only items you
            actually stock.
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {gaps
            .filter(
              (gap) =>
                !capture.parsed?.some(
                  (item) => item.name.trim().toLowerCase() === gap.itemName.trim().toLowerCase(),
                ),
            )
            .map((gap) => (
              <Button
                key={gap.itemName}
                variant="outline"
                disabled={capture.busy}
                onClick={() => {
                  setCountsConfirmed(false);
                  capture.setParsed((items) => [
                    ...(items ?? []),
                    { name: gap.itemName, quantity: null, unit: '' },
                  ]);
                }}
              >
                {gap.itemName}
              </Button>
            ))}
        </div>
      </div>
      <Button
        variant="outline"
        disabled={capture.busy}
        onClick={() => {
          setCountsConfirmed(false);
          capture.setParsed((items) => [...(items ?? []), { name: '', quantity: null, unit: '' }]);
        }}
      >
        Add a missing item manually
      </Button>
      {capture.parsed && capture.parsed.length > 0 && (
        <ReviewRows
          confirmed={countsConfirmed}
          onConfirm={setCountsConfirmed}
          items={capture.parsed}
          onChange={(items) => {
            setCountsConfirmed(false);
            capture.setParsed(items);
          }}
          busy={capture.busy}
          onSave={() => void handleSave()}
        />
      )}

      <div className="flex justify-end">
        {/* Deliberately NOT disabled while capture.busy: there is no
            AbortController or timeout anywhere in add-inventory-api.ts's fetch
            chain, so a request that hangs rather than rejects would leave
            `busy` true forever — disabling skip on it would trap the operator
            in this room with no way out, the exact dead end this product
            forbids. The cross-room leak that a disabled skip once guarded
            against is prevented structurally instead, by the `key={room.id}`
            remount above: a stale resolution lands in this room's unmounted
            tree, never in the next room's. */}
        <Button variant="ghost" onClick={skipRoom}>
          I&apos;ll do this later
        </Button>
      </div>
    </div>
  );
}

function ReviewRows({
  items,
  confirmed,
  onConfirm,
  onChange,
  busy,
  onSave,
}: {
  items: ParsedItem[];
  confirmed: boolean;
  onConfirm: (value: boolean) => void;
  onChange: (next: ParsedItem[]) => void;
  busy: boolean;
  onSave: () => void;
}) {
  const update = (i: number, patch: Partial<ParsedItem>) => {
    onChange(
      items.map((it, idx) => {
        if (idx !== i) return it;
        // A count the person typed is theirs, not the photo's: drop its tag.
        const base = 'quantity' in patch ? clearPhotoCount(it) : it;
        return { ...base, ...patch };
      }),
    );
  };
  const remove = (i: number) => {
    onChange(items.filter((_, idx) => idx !== i));
  };
  const duplicateNames =
    new Set(items.map((item) => item.name.trim().toLowerCase())).size !== items.length;
  const ready =
    !duplicateNames &&
    items.length > 0 &&
    items.every(
      (it) =>
        it.name.trim() &&
        !/^(unknown|unidentified)( item)?$/i.test(it.name.trim()) &&
        it.unit.trim() &&
        Number.isFinite(it.quantity) &&
        (it.quantity ?? 0) > 0,
    );

  return (
    <div className="space-y-3 rounded-lg border border-navy-10 bg-white p-4">
      <p className="text-body-sm font-medium text-navy">
        Found {items.length} item{items.length === 1 ? '' : 's'}. Review the names, units and actual
        opening counts. A photo may miss items or hidden stock.
      </p>
      {duplicateNames && (
        <p role="status" className="text-body-sm text-navy-60">
          Two rows share a name. Remove repeated views of the same item, or clarify the names,
          before saving.
        </p>
      )}
      <div className="space-y-2">
        {items.map((it, i) => {
          const tag = countReviewTag(it);
          return (
            <div key={i} className="flex flex-wrap items-center gap-2">
              {tag && <span className="text-tiny text-navy-60">{tag}</span>}
              <Input
                aria-label={`Item ${i + 1} name`}
                value={it.name}
                onChange={(e) => update(i, { name: e.target.value })}
                placeholder="Item name"
                className="flex-[2]"
              />
              <Input
                aria-label={`Item ${i + 1} quantity`}
                type="number"
                min={0}
                value={it.quantity ?? ''}
                onChange={(e) =>
                  update(i, { quantity: e.target.value === '' ? null : Number(e.target.value) })
                }
                className="w-20"
              />
              <Input
                aria-label={`Item ${i + 1} unit`}
                value={it.unit}
                onChange={(e) => update(i, { unit: e.target.value })}
                placeholder="unit"
                className="w-24"
              />
              <button
                type="button"
                onClick={() => remove(i)}
                aria-label={`Remove item ${i + 1}`}
                className="text-tiny font-medium text-navy-40 hover:text-destructive"
              >
                Remove
              </button>
            </div>
          );
        })}
      </div>
      <label className="flex gap-2 text-body-sm text-navy">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(event) => onConfirm(event.target.checked)}
        />
        I checked these opening quantities and units against the actual stock.
      </label>
      <Button
        onClick={onSave}
        disabled={!ready || !confirmed}
        loading={busy}
        loadingLabel="Saving items"
      >
        Save {items.length} item{items.length === 1 ? '' : 's'}
      </Button>
    </div>
  );
}
