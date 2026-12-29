import type { MobileItemCreateLine } from '@procuremate/shared-types';
import { CameraView } from 'expo-camera';
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { BrandIllustration } from '../../components/brand/brand-illustration';
import { Card } from '../../components/ui/card';
import { StatePanel } from '../../components/ui/state-panel';
import { createRoomItems } from '../../lib/api/inventory';
import { checkInDelivery } from '../../lib/api/receiving';
import type { CameraCaptureHandle } from '../../lib/device/camera';
import { useAppTheme } from '../../theme/use-app-theme';
import { OnboardingScreen } from './onboarding-screen';
import { TypedItemsForm, TypedItemsUnmatchedError } from '../inventory/typed-items-form';
import {
  addableLines,
  capturableRooms,
  commitLines,
  type ScanRoomOption,
} from '../scan/presentation';
import { useScanController } from '../scan/use-scan-controller';
import { loadLocations } from '../../lib/api/locations';
import type { MobileProductQueryScope } from '../../lib/query/query-key';
import { useRoomStepper } from '../rooms/use-room-stepper';

type ItemsScreenProps = Readonly<{
  loadRooms?: typeof loadLocations;
  onDone: () => void;
  scope: MobileProductQueryScope | null;
  submitTypedItems?: typeof createRoomItems;
  submitTypedFallback?: typeof checkInDelivery;
}>;

/**
 * Location Spec v1 §3 rebuild, mirrored onto the handheld — step 6 of 6.
 * Walks the rooms `confirm` just created, room by room. Both capture paths
 * land stock in the room on screen: the camera path wraps the phone's
 * EXISTING scan controller (§ camera-scan machinery), whose review now adds
 * new-to-the-room lines through the room-scoped create seam
 * (`createRoomItems` / POST /api/mobile/inventory) and counts matched ones
 * through `commit_scan_count`; typed items go through the same create seam
 * directly. The one detour left is deliberate and disclosed: when the rooms
 * this flow just created cannot be LOADED (a transient failure right after
 * confirm), typed items fall back to the receiving check-in seam — staged in
 * Receiving to be placed — because a dead-ended onboarding is worse than a
 * disclosed staging room.
 *
 * `scope` is null when `confirm` didn't hand back an organization id (e.g. a
 * cold restart mid-flow) — in that rare case this screen skips straight to
 * done rather than dead-ending on rooms it cannot resolve.
 */
export function ItemsScreen({
  loadRooms = loadLocations,
  onDone,
  scope,
  submitTypedItems = createRoomItems,
  submitTypedFallback = checkInDelivery,
}: ItemsScreenProps) {
  const theme = useAppTheme();
  const [rooms, setRooms] = useState<readonly ScanRoomOption[] | null>(null);
  const [roomsFailed, setRoomsFailed] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [typing, setTyping] = useState(false);
  const [saving, setSaving] = useState(false);
  // Items that actually landed, counted the moment each write returns rather
  // than at advance time: a room whose add succeeded but whose count-commit
  // failed still contributes to the "you must finish with at least one item"
  // check, even if the person then skips the room.
  const savedTotal = useRef(0);
  // The walk itself, with its double-advance guard: a slow save resolving
  // AFTER the person tapped "I'll do this later" must not advance twice.
  const stepper = useRoomStepper(rooms);
  const { isLastRoom, room: typedRoom, roomIndex } = stepper;

  useEffect(() => {
    if (scope === null) {
      onDone();
      return;
    }
    let active = true;
    void loadRooms()
      .then((locations) => {
        if (active) setRooms(capturableRooms(locations));
      })
      .catch(() => {
        if (active) setRoomsFailed(true);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scope/onDone identity is stable per mount
  }, []);

  /** Stock that landed. Counted separately from advancing, because a save can
   *  land and the step still stay on the room (a part-failed camera save). */
  function recordSaved(count: number) {
    savedTotal.current += count;
  }

  function advance() {
    const step = stepper.advance();
    if (step === 'ignored') return;
    setBlocked(false);
    if (step === 'finished') {
      if (savedTotal.current === 0) {
        // Refused: onboarding cannot finish with nothing on hand. Re-arm the
        // guard so the same room can try to finish again.
        setBlocked(true);
        stepper.reset();
        return;
      }
      onDone();
    }
  }

  async function submitTyped(lines: readonly MobileItemCreateLine[], requestKey: string) {
    if (scope === null) return;

    // The key is the form's, held stable across retries: minting one here per
    // attempt would let a retry after a lost response create the items twice.
    setSaving(true);
    try {
      let saved: number;
      if (typedRoom !== null) {
        const receipt = await submitTypedItems({
          roomId: typedRoom.id,
          lines,
          requestKey: `onboarding-items:${requestKey}`,
        });
        saved = receipt.lines_applied;
      } else {
        // Rooms failed to load, so there is no room to aim at — stage in
        // Receiving (disclosed in the panel copy) rather than dead-ending
        // the whole onboarding on a transient read failure. That seam uses the
        // strict name matcher and reports a miss as a completed receipt with
        // nothing applied; surface it as "not saved", not as success.
        const receipt = await submitTypedFallback({
          lines: lines.map((line) => ({
            mode: 'new' as const,
            display_name: line.display_name,
            quantity: line.quantity,
          })),
          requestKey: `onboarding-items:${requestKey}`,
        });
        if (receipt.lines_applied === 0 && (receipt.unmatched?.length ?? 0) > 0) {
          throw new TypedItemsUnmatchedError(receipt.unmatched ?? []);
        }
        saved = receipt.lines_applied;
      }
      recordSaved(saved);
      setTyping(false);
      advance();
    } finally {
      setSaving(false);
    }
  }

  return (
    <OnboardingScreen
      description="Add what you already have on hand. Scan a shelf per room, or type items in — you can always add more later."
      step={6}
      title="What do you have on hand?"
    >
      <BrandIllustration kind="items" size={128} />
      {blocked ? (
        <Text
          accessibilityRole="alert"
          style={[theme.typography.body, { color: theme.colors.critical }]}
        >
          Add at least one item to finish — scan a shelf or type them in.
        </Text>
      ) : null}

      {rooms === null && !roomsFailed ? (
        <StatePanel description="Loading the rooms you just created." title="Loading rooms" />
      ) : null}

      {roomsFailed ? (
        <StatePanel
          description="We couldn't load your rooms just now. You can still type items in below, or finish and add items later from Track."
          title="Rooms are unavailable"
        />
      ) : null}

      {rooms !== null && rooms.length > 0 && rooms[roomIndex] ? (
        <RoomCapture
          key={rooms[roomIndex]?.id}
          isLastRoom={isLastRoom}
          onAdvance={advance}
          onSaved={recordSaved}
          onSavingChange={setSaving}
          room={rooms[roomIndex]!}
          scope={scope}
        />
      ) : null}

      <Card>
        <View style={styles.typedHeading}>
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            Prefer to type it in?
          </Text>
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            {typedRoom !== null
              ? `List what you have — name and how many. They're added straight to ${typedRoom.name}.`
              : 'List what you have — name and how many. These land in Receiving to be placed.'}
          </Text>
        </View>

        {typing ? (
          <TypedItemsForm submit={submitTyped} />
        ) : (
          <Button
            label="Type your items instead"
            onPress={() => setTyping(true)}
            variant="secondary"
          />
        )}
      </Card>

      {/* Disabled mid-save: skipping while a write is in flight used to fire a
          second advance when it resolved, skipping the next room. */}
      <Button disabled={saving} label="I'll do this later" onPress={advance} variant="quiet" />
    </OnboardingScreen>
  );
}

function RoomCapture({
  isLastRoom,
  onAdvance,
  onSaved,
  onSavingChange,
  room,
  scope,
}: Readonly<{
  isLastRoom: boolean;
  onAdvance: () => void;
  onSaved: (count: number) => void;
  onSavingChange: (saving: boolean) => void;
  room: ScanRoomOption;
  scope: MobileProductQueryScope | null;
}>) {
  const theme = useAppTheme();
  const camera = useRef<CameraCaptureHandle | null>(null);
  const controller = useScanController({
    roomId: room.id,
    scope: scope ?? { userId: '', organizationId: '' },
  });
  const {
    addUnmatched,
    captureFromCamera,
    clearResult,
    commitCount,
    error,
    permission,
    requestAccess,
    reviewItems,
    status,
  } = controller;
  const saveable = commitLines(reviewItems).length;
  const addable = addableLines(reviewItems).length;
  const total = saveable + addable;
  const needsAccess = permission !== null && permission.status === 'denied';

  // One button does the whole room: lines new to it are CREATED with the
  // confirmed counts (in a brand-new room that is everything the photo read),
  // and lines already tracked here are COUNTED. Both receipts are returned by
  // the controller, so advancing is a plain sequence instead of racing state.
  // Each landed write is reported the moment it returns; a part-failed save
  // (add landed, count did not) stays on the room with the controller's error
  // showing, so the person can retry the count — the added lines have already
  // left the review list, so that retry cannot create them twice.
  async function saveRoom() {
    onSavingChange(true);
    try {
      if (addable > 0) {
        const created = await addUnmatched();
        if (created === null) return;
        onSaved(created.lines_applied);
      }
      if (saveable > 0) {
        const receipt = await commitCount();
        if (receipt === null) return;
        onSaved(receipt.applied.length);
      }
      onAdvance();
    } finally {
      onSavingChange(false);
    }
  }

  return (
    <Card>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        {isLastRoom ? 'Last room' : 'Next room'}
      </Text>
      <Text style={[theme.typography.title, { color: theme.colors.text }]}>{room.name}</Text>

      {error !== null ? (
        <Text
          accessibilityRole="alert"
          style={[theme.typography.body, { color: theme.colors.critical }]}
        >
          {error}
        </Text>
      ) : null}

      {needsAccess ? (
        <StatePanel
          actionLabel={permission?.canAskAgain === true ? 'Allow access' : 'Open settings'}
          description="ProcureMate needs camera access to read a shelf."
          onAction={() => void requestAccess()}
          title="Camera access is off"
          tone="empty"
        />
      ) : (
        <View style={styles.preview}>
          <CameraView ref={camera as never} style={StyleSheet.absoluteFill} testID="scan-camera" />
        </View>
      )}

      <Button
        disabled={needsAccess || status !== 'idle'}
        label="Capture shelf"
        loading={status === 'capturing' || status === 'analyzing'}
        loadingLabel={status === 'analyzing' ? 'Reading' : 'Capturing'}
        onPress={() => {
          if (camera.current !== null) void captureFromCamera(camera.current);
        }}
      />

      {reviewItems.length > 0 ? (
        <Button
          disabled={total === 0 || status === 'saving'}
          label={status === 'saving' ? 'Saving…' : `Save ${total} item${total === 1 ? '' : 's'}`}
          onPress={() => void saveRoom()}
        />
      ) : null}
      {reviewItems.length > 0 ? (
        <Button label="Discard this reading" onPress={clearResult} variant="quiet" />
      ) : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  preview: {
    aspectRatio: 3 / 4,
    borderRadius: 16,
    overflow: 'hidden',
    position: 'relative',
    width: '100%',
  },
  typedHeading: {
    gap: 4,
  },
});
