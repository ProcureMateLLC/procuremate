import type { MobileRecountRoom } from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { loadRecountPlan } from '../../lib/api/recount';
import type { commitScanCount } from '../../lib/api/scan';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { useRoomStepper } from '../rooms/use-room-stepper';
import { RoomCountForm } from './room-count-form';
import type { RecountTarget } from './route-params';

type RecountScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  /**
   * Whether a shelf photo may be offered: true only where the Scan tab would
   * open its camera (a live session), so an offline copy never opens a
   * camera whose reading it could not fetch.
   */
  canCapture?: boolean;
  commitCount?: typeof commitScanCount;
  initialMode?: 'review' | 'edit';
  onBack: () => void;
  /** After the last room's "Done" — Track Rooms, where the freshness now shows. */
  onDone: () => void;
  target: RecountTarget;
}>;

/**
 * The recount rhythm (spec C2): the server's plan, walked room by room with
 * the same stepper onboarding uses, each room a `RoomCountForm`. The phone
 * decides nothing — the order and the suggestions are the plan's, and every
 * save is a `commit_scan_count`. A single-room target (from that room's
 * detail) is the same screen on a one-room list.
 */
export function RecountScreen({
  bootstrap,
  canCapture = false,
  commitCount,
  initialMode = 'edit',
  onBack,
  onDone,
  target,
}: RecountScreenProps) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const planQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'recount',
    ),
    queryFn: ({ signal }) => loadRecountPlan({ signal }),
  });
  // The walk is pinned to the order the plan FIRST arrived in. Every save
  // re-reads the plan, and the server re-sorts it (never → stale → aging →
  // fresh), so the room just counted would otherwise drop to the back of a
  // live list while the stepper's index stayed put — replacing the finding
  // mid-read, re-presenting counted rooms, and never reaching the last one.
  // The live plan is still read for the header's freshness line.
  const [walk, setWalk] = useState<readonly MobileRecountRoom[] | null>(null);
  if (walk === null && planQuery.data !== undefined) {
    // Derived state set during render: React re-renders before committing,
    // so the pinned list is in place on the first paint of the plan.
    setWalk(selectRooms(planQuery.data.rooms, target));
  }
  const stepper = useRoomStepper(walk);
  const retry = () => {
    void planQuery.refetch();
  };

  function advance() {
    if (stepper.advance() === 'finished') onDone();
  }

  async function refreshAfterSave() {
    // The plan and Today are in the inventory family, so one plan covers the
    // list, this room's detail, the freshness, and the nudge.
    await Promise.all(
      mobileInvalidationPlan(
        { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
        'inventory',
      ).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
    );
  }

  if (!bootstrap.capabilities.atomic_scan_commit) {
    // Reached by a Today card on a flag-off build: say so, never a blank.
    return (
      <RecountShell onBack={onBack}>
        <StatePanel
          description="Counting from this phone is turned off for now. Counts can still be corrected from the web app."
          title="Counting is off on this phone"
        />
      </RecountShell>
    );
  }

  // `walk` is null on the render setWalk is called from; React re-renders
  // before committing it, so this branch never paints past the skeleton.
  if (planQuery.data === undefined || walk === null) {
    if (planQuery.isPending || planQuery.data !== undefined) {
      return (
        <RecountShell onBack={onBack}>
          <View
            accessibilityLabel="Loading rooms to count"
            accessibilityRole="progressbar"
            style={{ gap: theme.spacing.lg }}
          >
            {[0, 1, 2].map((index) => (
              <View
                key={index}
                style={[
                  styles.skeleton,
                  { backgroundColor: theme.colors.surfaceMuted, borderRadius: theme.radii.lg },
                ]}
              />
            ))}
          </View>
        </RecountShell>
      );
    }
    const offline = isOffline(planQuery.error);
    return (
      <RecountShell onBack={onBack}>
        <StatePanel
          actionLabel="Try again"
          description={
            offline
              ? 'Reconnect to load the rooms to count.'
              : (problemMessage(planQuery.error) ??
                'ProcureMate could not load the rooms to count.')
          }
          onAction={retry}
          title={offline ? "You're offline" : 'Rooms could not load'}
          tone={offline ? 'offline' : 'error'}
        />
      </RecountShell>
    );
  }

  const room = stepper.room;
  if (walk.length === 0 || room === null) {
    return (
      <RecountShell onBack={onBack}>
        {target.kind === 'room' ? (
          <StatePanel
            actionLabel="Choose another room"
            description="It may have been removed, or it is a staging room that is never counted."
            onAction={onBack}
            title="That room is not here"
          />
        ) : (
          <StatePanel
            description="Add a room from Track and it will show up here, ready to count."
            title="No rooms to count yet"
          />
        )}
      </RecountShell>
    );
  }

  // Freshness comes from the latest plan so a landed save shows up under the
  // header ("Counted today") even though the walk itself does not move.
  const freshness =
    planQuery.data.rooms.find((candidate) => candidate.id === room.id)?.freshness ?? room.freshness;

  return (
    <RecountShell onBack={onBack}>
      <View style={styles.heading}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {`Room ${stepper.roomIndex + 1} of ${walk.length} · ${room.name}`}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {room.buildingName}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {freshness.sublabel === null
            ? freshness.label
            : `${freshness.label} · ${freshness.sublabel}`}
        </Text>
      </View>
      <RoomCountForm
        key={room.id}
        captureScope={
          canCapture
            ? { userId: bootstrap.user.id, organizationId: bootstrap.organization.id }
            : null
        }
        commitCount={commitCount}
        initialMode={initialMode}
        isLastRoom={stepper.isLastRoom}
        onAdvance={advance}
        onSaved={refreshAfterSave}
        room={room}
      />
    </RecountShell>
  );
}

/**
 * The rooms to walk. A single-room target that the plan does not carry (a
 * reserved room, a removed one, a bad id) is an empty list, which the screen
 * reports rather than silently widening to every room.
 */
function selectRooms(
  planRooms: readonly MobileRecountRoom[],
  target: RecountTarget,
): readonly MobileRecountRoom[] {
  if (target.kind === 'plan') return planRooms;
  return planRooms.filter((room) => room.id === target.roomId);
}

function RecountShell({ children, onBack }: Readonly<{ children: ReactNode; onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen>
      <ScreenHeader title="Room accuracy check" onBack={onBack} backLabel="Back to rooms" />
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.lg }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        testID="recount-screen"
      >
        {children}
      </ScrollView>
    </AppScreen>
  );
}

function isOffline(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'offline';
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  heading: {
    gap: 4,
  },
  skeleton: {
    height: 88,
  },
});
