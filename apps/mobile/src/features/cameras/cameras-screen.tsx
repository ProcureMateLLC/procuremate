import type { MobileCamera, MobileHelperLine } from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { Icon } from '../../components/ui/icon';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { CameraRoomView } from './camera-room-view';
import { SUPPORT_EMAIL_ADDRESS } from '../help/copy';
import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { loadCameraStatus } from '../../lib/api/cameras';
import { isApiProblem } from '../../lib/api/envelope';
import { getConnectivity, observeConnectivity, type Connectivity } from '../../lib/device/network';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import {
  cameraSeenLabel,
  coverageLabel,
  helperPillKind,
  helperSeenLabel,
  reviewButtonLabel,
  unrecognizedLabel,
  watchPillKind,
} from './presentation';

/** The web polls its camera page; the phone re-reads at the same pace, but only while this screen is in front. */
const CAMERAS_REFETCH_INTERVAL_MS = 60_000;

/** Verbatim from the web camera page's watch panel — the two must never disagree on this. */
export const INFERENCE_DISABLED_NOTICE =
  'Camera analysis is switched off for this deployment, so nothing these cameras see is being recorded yet. Nothing on this screen can turn it on — ask ProcureMate.';

/**
 * What each camera is watching and what waits for review — the web camera
 * hub, rendered. The runtime line and camera rows come from the unchanged
 * `/api/mobile/cameras` contract. Managers can open native setup on supported
 * phones; other clients retain the facility-computer handoff.
 */
export function CamerasScreen({
  bootstrap,
  canUseWebHandoff = false,
  focused = true,
  onBack,
  onOpenWebHandoff,
  onReviewPress,
  onScanRoom,
  onStartSetup,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  canUseWebHandoff?: boolean;
  /** False while another screen sits on top; polling pauses so a hidden screen never re-reads. */
  focused?: boolean;
  onBack?: () => void;
  onOpenWebHandoff?: (destination: 'camera') => Promise<void>;
  onReviewPress: () => void;
  onScanRoom?: (roomId: string) => void;
  onStartSetup?: () => void;
}>) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const [connection, setConnection] = useState<Connectivity['status']>('unknown');
  const [needsFreshStatus, setNeedsFreshStatus] = useState(false);
  const network = useRef({
    status: 'unknown' as Connectivity['status'],
    revision: 0,
    requestRevision: -1,
    needsFreshStatus: false,
  });
  const camerasQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'cameras',
    ),
    queryFn: ({ signal }) => loadCameraStatus({ signal }),
    staleTime: 30_000,
    refetchInterval: focused && connection !== 'offline' ? CAMERAS_REFETCH_INTERVAL_MS : false,
  });
  const { refetch } = camerasQuery;
  useEffect(() => {
    let active = true;
    let observed = false;
    const cache = queryClient.getQueryCache();
    const query = cache.find({
      queryKey: mobileProductQueryKey(
        { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
        'cameras',
      ),
      exact: true,
    });
    // Commit the confirmed camera data before removing its cached-status warning.
    const unsubscribe = cache.subscribe((event) => {
      if (event.type !== 'updated' || event.query !== query) return;
      if (event.action.type === 'fetch') {
        network.current.requestRevision = network.current.revision;
      }
      if (
        event.action.type === 'success' &&
        !event.action.manual &&
        network.current.needsFreshStatus &&
        network.current.status !== 'offline' &&
        network.current.requestRevision === network.current.revision
      ) {
        network.current.needsFreshStatus = false;
        setNeedsFreshStatus(false);
      }
    });
    const update = (next: Connectivity) => {
      if (!active || network.current.status === next.status) return;
      network.current.status = next.status;
      network.current.revision++;
      setConnection(next.status);
      if (next.status === 'offline') {
        network.current.needsFreshStatus = true;
        setNeedsFreshStatus(true);
        // A first load has no cached data, so reconnect would otherwise reuse its old request.
        void queryClient.cancelQueries({
          queryKey: mobileProductQueryKey(
            { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
            'cameras',
          ),
          exact: true,
        });
      } else if (next.status === 'online' && network.current.needsFreshStatus && focused) {
        void refetch();
      }
    };
    const subscription = observeConnectivity((next) => {
      observed = true;
      update(next);
    });
    void getConnectivity()
      .then((next) => {
        if (!observed) update(next);
      })
      .catch(() => undefined);
    // Reconnecting under another screen must wait until Cameras is visible again.
    if (focused && network.current.status === 'online' && network.current.needsFreshStatus)
      void refetch();
    return () => {
      active = false;
      subscription.remove();
      unsubscribe();
    };
  }, [focused, refetch, queryClient, bootstrap.user.id, bootstrap.organization.id]);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // The hand-off exists because adding a camera happens on the web. It opens the
  // Cameras page, which gives every owner and manager an Add camera — including
  // a session the web hides its runtime from (`helper` is null), where that page
  // says how to ask ProcureMate to switch camera setup on — and Remove camera
  // for a retired one.
  const showHandoff =
    onStartSetup === undefined &&
    canUseWebHandoff &&
    bootstrap.role !== 'staff' &&
    onOpenWebHandoff !== undefined;

  const retry = () => {
    void camerasQuery.refetch();
  };
  const openHandoff = async (): Promise<void> => {
    if (onOpenWebHandoff === undefined) return;
    setHandoffError(null);
    try {
      await onOpenWebHandoff('camera');
    } catch (error) {
      setHandoffError(error instanceof Error ? error.message : 'Could not open secure web access');
    }
  };

  const offline =
    connection === 'offline' || (isOffline(camerasQuery.error) && !camerasQuery.isFetching);
  if (camerasQuery.data === undefined) {
    if (camerasQuery.isPending && !offline) return <CamerasLoadingScreen onBack={onBack} />;
    return (
      <CamerasFailureScreen
        error={camerasQuery.error}
        offline={offline}
        onBack={onBack}
        onRetry={retry}
      />
    );
  }

  const status = camerasQuery.data;
  const selectedIndex = status.cameras.findIndex((camera) => camera.id === selectedId);
  const selectedCamera = status.cameras[selectedIndex];
  const statusNotices = (
    <>
      {needsFreshStatus || camerasQuery.isError ? (
        <StatePanel
          actionLabel="Try again"
          announce
          description={`This is the last reported camera status. ${
            offline
              ? 'Connect to the internet to see the latest camera status.'
              : camerasQuery.isFetching
                ? 'Checking for the latest camera status.'
                : (problemMessage(camerasQuery.error) ?? 'Try again to check the current status.')
          }`}
          onAction={retry}
          title={offline ? "You're offline" : 'This status may be out of date'}
          tone={offline ? 'offline' : 'empty'}
        />
      ) : null}
      {status.inferenceDisabled ? (
        // Keep the web's explanation visible wherever the phone shows camera status.
        <StatePanel
          announce
          description={INFERENCE_DISABLED_NOTICE}
          title="Camera analysis is switched off"
          tone="empty"
        />
      ) : null}
    </>
  );
  const handoffButton = showHandoff ? (
    <View style={{ gap: theme.spacing.md }}>
      <Button
        accessibilityHint="Opens secure web access on the camera page"
        label="Add or connect a camera on the web"
        loadingLabel="Opening secure web access"
        onPress={openHandoff}
        variant="secondary"
      />
      {handoffError === null ? null : (
        <StatePanel
          actionLabel="Try again"
          announce
          description={handoffError}
          onAction={() => void openHandoff()}
          title="Secure web access could not open"
          tone="error"
        />
      )}
    </View>
  ) : null;

  if (selectedCamera)
    return (
      <AppScreen edges={['top', 'left', 'right']}>
        <CameraRoomView
          key={selectedCamera.id}
          camera={selectedCamera}
          statusNotices={statusNotices}
          bootstrap={bootstrap}
          index={selectedIndex}
          total={status.cameras.length}
          onPrevious={() =>
            setSelectedId(status.cameras[Math.max(0, selectedIndex - 1)]?.id ?? null)
          }
          onNext={() =>
            setSelectedId(
              status.cameras[Math.min(status.cameras.length - 1, selectedIndex + 1)]?.id ?? null,
            )
          }
          onClose={() => setSelectedId(null)}
          onScanRoom={onScanRoom}
        />
      </AppScreen>
    );

  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScreenHeader title="Cameras" onBack={onBack} />
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.xl, padding: theme.spacing.xl }}
        refreshControl={
          <RefreshControl
            onRefresh={retry}
            refreshing={camerasQuery.isRefetching}
            tintColor={theme.colors.textMuted}
          />
        }
        showsVerticalScrollIndicator={false}
        testID="cameras-screen"
      >
        <View style={styles.heading}>
          {status.coverage.total > 0 ? (
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {coverageLabel(status.coverage)}
            </Text>
          ) : null}
        </View>
        {statusNotices}
        {status.cameras.length === 0 ? (
          <StatePanel
            description="Add a camera when you want shelves watched for you."
            title="No cameras yet — shelf scans still work"
            tone="success"
          />
        ) : (
          <View style={{ gap: theme.spacing.lg }}>
            <Text style={[theme.typography.title, { color: theme.colors.text }]}>Your rooms</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing.md }}>
              {status.cameras.map((camera) => (
                <View
                  key={camera.id}
                  style={{ flexGrow: 1, flexBasis: '45%', gap: theme.spacing.sm }}
                >
                  <CameraCard
                    camera={camera}
                    onReviewPress={onReviewPress}
                    onOpen={() => setSelectedId(camera.id)}
                  />
                </View>
              ))}
            </View>
          </View>
        )}
        {status.helper === null ? null : <HelperCard helper={status.helper} />}
        {bootstrap.role !== 'staff' ? (
          <Button
            label="Add camera"
            onPress={onStartSetup ?? (() => setAdding((value) => !value))}
          />
        ) : null}
        {adding ? (
          <Card>
            {/* `helper` is null exactly when the web keeps camera setup switched off
                for this session: its Add camera then opens the page that asks
                ProcureMate to switch it on, so promising a setup that finds cameras
                would describe a flow this person cannot reach. */}
            <Text
              accessibilityRole="header"
              style={[theme.typography.title, { color: theme.colors.text }]}
            >
              {status.helper === null
                ? 'Camera setup isn’t switched on for you yet'
                : 'Connect at the facility'}
            </Text>
            {status.helper === null ? (
              <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                Camera setup is switched on workspace by workspace. Email {SUPPORT_EMAIL_ADDRESS}{' '}
                and ProcureMate will switch it on and connect your camera with you.
              </Text>
            ) : (
              <>
                <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                  Open ProcureMate on the computer beside your cameras. Choose Cameras, then Add
                  camera. The camera setup will find cameras and show their picture so you can
                  identify each one.
                </Text>
                <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                  Keep that computer running. Once connected, refresh this page and choose a room
                  for each camera.
                </Text>
                <Button label="Check for connected cameras" onPress={retry} variant="secondary" />
              </>
            )}
            {handoffButton}
            <Button label="Close camera setup" onPress={() => setAdding(false)} variant="quiet" />
          </Card>
        ) : (
          handoffButton
        )}
      </ScrollView>
    </AppScreen>
  );
}

function HelperCard({ helper }: Readonly<{ helper: MobileHelperLine }>) {
  const theme = useAppTheme();
  return (
    <Card>
      <View
        accessibilityLabel={`Camera runtime. ${helper.label}. ${helper.title}. ${helper.description}`}
        accessible
        style={{ gap: theme.spacing.sm }}
      >
        <View style={styles.kicker}>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            Camera runtime
          </Text>
          <StatusPill kind={helperPillKind(helper.tone)} label={helper.label} />
        </View>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {helper.title}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {helper.description}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {helper.version === null
            ? helperSeenLabel(helper.lastSeenAt)
            : `Version ${helper.version} · ${helperSeenLabel(helper.lastSeenAt)}`}
        </Text>
      </View>
    </Card>
  );
}

function CameraCard({
  camera,
  onReviewPress,
  onOpen,
}: Readonly<{ camera: MobileCamera; onReviewPress: () => void; onOpen: () => void }>) {
  const theme = useAppTheme();
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: theme.radii.lg,
        overflow: 'hidden',
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open ${camera.label}`}
        onPress={onOpen}
        style={({ pressed }) => ({
          opacity: pressed ? 0.8 : 1,
          padding: theme.spacing.md,
          backgroundColor: theme.colors.surfaceMuted,
          alignItems: 'center',
          minHeight: 96,
          justifyContent: 'center',
          gap: theme.spacing.xs,
        })}
      >
        <Icon name="cameras" color={theme.colors.textMuted} size={32} />
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          View room activity
        </Text>
      </Pressable>
      <View style={{ gap: theme.spacing.sm, padding: theme.spacing.md }}>
        <View
          accessibilityLabel={`${camera.label}. ${camera.roomName ?? 'No room yet'}. ${camera.pill.label}. ${cameraSeenLabel(camera.lastSeenAt)}`}
          accessible
          style={{ gap: theme.spacing.xs }}
        >
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            {camera.label}
          </Text>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {camera.roomName ?? 'No room yet'}
          </Text>
          <StatusPill kind={watchPillKind(camera.pill.tone)} label={camera.pill.label} />
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {cameraSeenLabel(camera.lastSeenAt)}
          </Text>
          {camera.lastError === null ? null : (
            <Text style={[theme.typography.caption, { color: theme.colors.critical }]}>
              {camera.lastError}
            </Text>
          )}
          {camera.unrecognizedCount > 0 ? (
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {unrecognizedLabel(camera.unrecognizedCount)}
            </Text>
          ) : null}
        </View>
        {camera.pendingReviewCount > 0 ? (
          <Button
            accessibilityHint={`Opens the review queue for ${camera.label}`}
            label={reviewButtonLabel(camera.pendingReviewCount)}
            onPress={onReviewPress}
            variant="secondary"
          />
        ) : null}
      </View>
    </View>
  );
}

function CamerasLoadingScreen({ onBack }: Readonly<{ onBack?: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScreenHeader title="Cameras" onBack={onBack} />
      <View style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <View
          accessibilityLabel="Loading camera status"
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
      </View>
    </AppScreen>
  );
}

function CamerasFailureScreen({
  error,
  offline,
  onBack,
  onRetry,
}: Readonly<{ error: unknown; offline: boolean; onBack?: () => void; onRetry: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScreenHeader title="Cameras" onBack={onBack} />
      <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <StatePanel
          actionLabel="Try again"
          description={
            offline
              ? 'Connect to the internet to see what the cameras are watching.'
              : (problemMessage(error) ?? 'ProcureMate could not load the camera status.')
          }
          onAction={onRetry}
          title={offline ? "You're offline" : 'Cameras could not load'}
          tone={offline ? 'offline' : 'error'}
        />
      </View>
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
  centered: {
    flex: 1,
    justifyContent: 'center',
  },
  heading: {
    gap: 4,
  },
  kicker: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'space-between',
  },
  loading: {
    flex: 1,
  },
  skeleton: {
    height: 120,
  },
});
