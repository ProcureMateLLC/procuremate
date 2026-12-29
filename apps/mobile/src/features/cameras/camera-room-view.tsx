import type { MobileCamera } from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState, type ReactNode } from 'react';
import { PanResponder, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Button } from '../../components/ui/button';
import { ScreenHeader } from '../../components/ui/screen-header';
import { Icon } from '../../components/ui/icon';
import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { loadTimeline } from '../../lib/api/timeline';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { TimelineEventRow } from '../timeline/timeline-event-row';
import { CameraPlacement } from './camera-placement';
import { cameraSeenLabel, watchPillKind } from './presentation';

export function CameraRoomView({
  camera,
  statusNotices,
  bootstrap,
  index,
  total,
  onPrevious,
  onNext,
  onClose,
  onScanRoom,
}: Readonly<{
  camera: MobileCamera;
  statusNotices: ReactNode;
  bootstrap: ReadyMobileBootstrap;
  index: number;
  total: number;
  onPrevious: () => void;
  onNext: () => void;
  onClose: () => void;
  onScanRoom?: (roomId: string) => void;
}>) {
  const theme = useAppTheme();
  const [expanded, setExpanded] = useState(false);
  const [placing, setPlacing] = useState(false);
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const query = useQuery({
    queryKey: mobileProductQueryKey(scope, 'timeline', 'camera-room', camera.roomId),
    queryFn: ({ signal }) =>
      loadTimeline({ roomId: camera.roomId ?? undefined, days: 30 }, { signal }),
    enabled: expanded && camera.roomId !== null,
  });
  const swipe = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, gesture) =>
          Math.abs(gesture.dx) > 30 && Math.abs(gesture.dx) > Math.abs(gesture.dy),
        onPanResponderRelease: (_, gesture) => {
          if (gesture.dx < -40) onNext();
          if (gesture.dx > 40) onPrevious();
        },
      }),
    [onNext, onPrevious],
  );
  const sheet = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, gesture) => Math.abs(gesture.dy) > 15,
        onPanResponderRelease: (_, gesture) => {
          if (gesture.dy < -20) setExpanded(true);
          if (gesture.dy > 20) setExpanded(false);
        },
      }),
    [],
  );
  if (placing)
    return (
      <View style={styles.screen}>
        <ScreenHeader title="Place your camera" onBack={() => setPlacing(false)} />
        <ScrollView contentContainerStyle={{ padding: theme.spacing.lg }}>
          <CameraPlacement
            bootstrap={bootstrap}
            cameraId={camera.id}
            roomId={camera.roomId}
            onDone={() => setPlacing(false)}
          />
        </ScrollView>
      </View>
    );
  return (
    <View style={styles.screen}>
      <ScreenHeader
        title={camera.roomName ?? camera.label}
        onBack={onClose}
        backLabel="All cameras"
        action={
          bootstrap.role !== 'staff' ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Place camera in a room"
              onPress={() => setPlacing(true)}
              style={styles.iconButton}
            >
              <Icon name="settings" size={20} color={theme.colors.text} />
            </Pressable>
          ) : undefined
        }
      />
      <ScrollView contentContainerStyle={{ paddingBottom: theme.spacing.xl }}>
        <View
          {...swipe.panHandlers}
          testID="camera-room-swipe"
          style={[
            styles.monitor,
            {
              backgroundColor: theme.colors.surfaceMuted,
              padding: theme.spacing.lg,
              gap: theme.spacing.md,
            },
          ]}
        >
          {statusNotices}
          <View style={styles.statusLine}>
            <Icon name="cameras" size={24} color={theme.colors.textMuted} />
            <Text style={[theme.typography.bodyStrong, styles.fill, { color: theme.colors.text }]}>
              {camera.label}
            </Text>
          </View>
          <StatusPill kind={watchPillKind(camera.pill.tone)} label={camera.pill.label} />
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {cameraSeenLabel(camera.lastSeenAt)}
          </Text>
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Review pictures are stored on the facility computer today. Review room activity below or
            scan the shelf with your phone.
          </Text>
          {camera.lastError ? (
            <Text style={[theme.typography.caption, { color: theme.colors.critical }]}>
              {camera.lastError}
            </Text>
          ) : null}
        </View>
        <View
          style={[
            styles.paging,
            { paddingHorizontal: theme.spacing.lg, paddingVertical: theme.spacing.sm },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Previous camera"
            accessibilityState={{ disabled: index === 0 }}
            disabled={index === 0}
            onPress={onPrevious}
            style={[styles.iconButton, { opacity: index === 0 ? 0.35 : 1 }]}
          >
            <View style={styles.previous}>
              <Icon name="chevron" size={20} color={theme.colors.text} />
            </View>
          </Pressable>
          <Text
            style={[theme.typography.caption, { color: theme.colors.textMuted }]}
          >{`${index + 1} of ${total}${total > 1 ? ' · Swipe to switch' : ''}`}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Next camera"
            accessibilityState={{ disabled: index === total - 1 }}
            disabled={index === total - 1}
            onPress={onNext}
            style={[styles.iconButton, { opacity: index === total - 1 ? 0.35 : 1 }]}
          >
            <Icon name="chevron" size={20} color={theme.colors.text} />
          </Pressable>
        </View>
        {camera.roomId && onScanRoom ? (
          <View style={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.lg }}>
            <Button label="Scan this room" onPress={() => onScanRoom(camera.roomId!)} />
          </View>
        ) : null}
        <View
          style={[
            styles.activity,
            { borderColor: theme.colors.border, padding: theme.spacing.lg, gap: theme.spacing.lg },
          ]}
        >
          <View {...sheet.panHandlers} testID="camera-activity-handle">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={expanded ? 'Hide room activity' : 'Show room activity'}
              accessibilityState={{ expanded }}
              onPress={() => setExpanded((value) => !value)}
              style={styles.handle}
            >
              <View style={[styles.grip, { backgroundColor: theme.colors.border }]} />
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                Room activity
              </Text>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                {expanded ? 'Drag down to see less' : 'Drag up to see more'}
              </Text>
            </Pressable>
          </View>
          {expanded && camera.roomId === null ? (
            <StatePanel
              title="Choose a room first"
              description="Assign this camera to a room to see its activity."
            />
          ) : null}
          {expanded && camera.roomId !== null ? (
            <View style={{ gap: theme.spacing.md }}>
              {query.isPending ? (
                <Text accessibilityRole="progressbar">Loading room activity…</Text>
              ) : null}
              {query.isError ? (
                <StatePanel
                  title="Room activity could not load"
                  description="Reconnect and try again."
                  actionLabel="Try again"
                  onAction={() => void query.refetch()}
                  tone="error"
                />
              ) : null}
              {query.data?.events.map((event) => (
                <TimelineEventRow key={event.id} event={event} showDate />
              ))}
              {query.data?.events.length === 0 ? (
                <StatePanel
                  title="No recent changes"
                  description="Recorded changes in this room will appear here."
                />
              ) : null}
              {query.data?.truncated ? (
                <Text style={{ color: theme.colors.textMuted }}>
                  Showing the most recent activity.
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  fill: { flex: 1 },
  monitor: { minHeight: 220, justifyContent: 'center' },
  statusLine: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  paging: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  iconButton: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  previous: { transform: [{ rotate: '180deg' }] },
  activity: { borderTopWidth: 1, borderTopLeftRadius: 24, borderTopRightRadius: 24 },
  handle: { minHeight: 76, alignItems: 'center', gap: 8 },
  grip: { width: 36, height: 4, borderRadius: 2 },
});
