import { ScreenModal } from '../../components/ui/screen-modal';
import type { MobileLocationsResponse } from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Image } from 'expo-image';
import { CameraView, type BarcodeScanningResult } from 'expo-camera';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { StatePanel } from '../../components/ui/state-panel';
import { loadLocations } from '../../lib/api/locations';
import { readBarcodeResult } from '../../lib/device/camera';
import { toRouterHref } from '../../lib/navigation/destination';
import {
  mobileProductQueryKey,
  type ReadyMobileBootstrap,
  type MobileProductQueryScope,
} from '../../lib/query/query-key';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { useAppTheme } from '../../theme/use-app-theme';
import {
  accessActionLabel,
  CAMERA_ACCESS_DESCRIPTION,
  CAMERA_ACCESS_OFF_TITLE,
  HOSTED_VISION_DISCLOSURE,
} from './copy';
import type { CaptureQueueRecord } from '../../lib/offline/capture-queue';
import {
  capturableRooms,
  unresolvedCount,
  type ScanReviewItem,
  type ScanRoomOption,
} from './presentation';
import { QueuePanel, ReviewList } from './review-results';
import { RoomPicker } from './room-picker';
import { ItemIdentityPicker, type ItemIdentityChoice } from '../inventory/item-identity-picker';
import { useVideoCapture } from './use-video-capture';
import { useScanController } from './use-scan-controller';

export type ScanCaptureSource = Readonly<{
  record: CaptureQueueRecord;
  scope: MobileProductQueryScope;
}>;

export function ScanScreen({
  bootstrap,
  offline = false,
}: Readonly<{ bootstrap: ReadyMobileBootstrap; offline?: boolean }>) {
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const queryClient = useQueryClient();
  const locations = useQuery({
    queryKey: mobileProductQueryKey(scope, 'locations'),
    queryFn: ({ signal }) => loadLocations({ signal }),
  });
  const rooms = useMemo(() => capturableRooms(locations.data ?? emptyLocations), [locations.data]);
  const refreshInventory = () =>
    Promise.all(
      mobileInvalidationPlan(scope, 'inventory').map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    ).then(() => undefined);
  return (
    <ScanExperience
      scope={scope}
      roomOptions={rooms}
      roomsLoading={locations.isPending}
      roomsError={locations.isError}
      onRetryRooms={() => void locations.refetch()}
      onInventoryChanged={refreshInventory}
      offline={offline}
      canAddNew={bootstrap.capabilities.onboarding_capture}
      canCommit={bootstrap.capabilities.atomic_scan_commit}
    />
  );
}

export function ScanExperience({
  scope,
  offline = false,
  canAddNew = false,
  canCommit = false,
  initialRoom,
  roomOptions = [],
  roomsLoading = false,
  roomsError = false,
  onRetryRooms = () => undefined,
  onInventoryChanged,
  onRead,
  onCancel,
}: Readonly<{
  scope: MobileProductQueryScope;
  offline?: boolean;
  canAddNew?: boolean;
  canCommit?: boolean;
  initialRoom?: ScanRoomOption;
  roomOptions?: readonly ScanRoomOption[];
  roomsLoading?: boolean;
  roomsError?: boolean;
  onRetryRooms?: () => void;
  onInventoryChanged?: () => Promise<void>;
  onRead?: (items: readonly ScanReviewItem[], source: ScanCaptureSource) => void;
  onCancel?: () => void;
}>) {
  const theme = useAppTheme();
  const router = useRouter();
  const [focused, setFocused] = useState(true);
  const [roomId, setRoomId] = useState<string | null>(initialRoom?.id ?? null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [showDisclosure, setShowDisclosure] = useState(false);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameraKey, setCameraKey] = useState(0);
  const [editing, setEditing] = useState(false);
  const [failedPreviewId, setFailedPreviewId] = useState<string | null>(null);
  const camera = useRef<CameraView | null>(null);
  const video = useVideoCapture();
  const stopVideo = video.stop;
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => {
        stopVideo();
        setFocused(false);
        setCameraReady(false);
      };
    }, [stopVideo]),
  );
  const longPressed = useRef(false);
  const [changingItem, setChangingItem] = useState<string | null>(null);
  const videoMode = video.state === 'starting' || video.state === 'recording';
  const rooms = initialRoom ? [initialRoom] : roomOptions;
  const selected = rooms.find((room) => room.id === roomId);
  const controller = useScanController({ roomId, scope, onInventoryChanged });
  const {
    added,
    addUnmatched,
    analysis,
    barcode,
    captureFromCamera,
    captureFromLibrary,
    clearResult,
    commitCount,
    committed,
    discardCapture,
    error,
    permission,
    records,
    requestAccess,
    retryCapture,
    reviewItems,
    scanBarcode,
    setQuantity,
    status,
  } = controller;
  const visibleRecords = initialRoom
    ? records.filter(
        (record) =>
          record.context?.kind === 'capture_analysis' &&
          record.context.roomId === initialRoom.id &&
          !record.confirmedCount,
      )
    : records;
  const delivered = useRef<string | null>(null);
  useEffect(() => {
    if (
      analysis !== null &&
      controller.captureRecord !== null &&
      onRead &&
      delivered.current !== controller.captureRecord.id
    ) {
      delivered.current = controller.captureRecord.id;
      onRead(reviewItems, { record: controller.captureRecord, scope });
    }
  }, [analysis, controller.captureRecord, onRead, reviewItems, scope]);
  const hasResult = analysis !== null || added !== null;
  const resultRoom = rooms.find((room) => room.id === controller.captureRoomId);
  const busy = status !== 'idle' || video.state !== 'idle';
  const paused = pickerOpen || queueOpen || showDisclosure || video.frames.length > 0;
  const changing = reviewItems.find((item) => item.key === changingItem);
  const pickIdentity = (choice: ItemIdentityChoice) => {
    if (changingItem) controller.setIdentity(changingItem, choice);
    setChangingItem(null);
  };
  const reset = () => {
    clearResult();
    setEditing(false);
  };
  const onBarcode = useCallback(
    (result: BarcodeScanningResult) => {
      if (
        status !== 'idle' ||
        barcode !== null ||
        hasResult ||
        offline ||
        video.state !== 'idle' ||
        paused
      )
        return;
      const read = readBarcodeResult(result);
      if (read !== undefined) void scanBarcode(read.data);
    },
    [barcode, hasResult, offline, paused, scanBarcode, status, video.state],
  );
  const canCapture =
    !busy && selected !== undefined && cameraReady && !hasResult && video.frames.length === 0;

  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.cameraScreen, { backgroundColor: theme.colors.navy }]}>
        {permission?.status === 'granted' && focused && !hasResult ? (
          <CameraView
            key={`${cameraKey}:${videoMode ? 'video' : 'picture'}`}
            mode={videoMode ? 'video' : 'picture'}
            mute
            videoQuality="720p"
            barcodeScannerSettings={{
              barcodeTypes: ['ean13', 'ean8', 'upc_a', 'upc_e', 'code128', 'code39'],
            }}
            onBarcodeScanned={onBarcode}
            onCameraReady={() => {
              setCameraReady(true);
              setCameraError(null);
              if (videoMode && camera.current) void video.onReady(camera.current);
            }}
            onMountError={() => {
              video.stop();
              setCameraReady(false);
              setCameraError('The camera could not start. Try again or choose a photo.');
            }}
            ref={camera as never}
            style={StyleSheet.absoluteFill}
            testID="scan-camera"
          />
        ) : null}
        <View style={styles.topBar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              selected
                ? [selected.buildingName, selected.name].filter(Boolean).join(' · ')
                : 'Choose a room'
            }
            disabled={busy || hasResult || video.frames.length > 0 || initialRoom !== undefined}
            onPress={() => setPickerOpen(true)}
            style={[styles.roomChip, { backgroundColor: theme.colors.surface }]}
          >
            <Text
              numberOfLines={2}
              style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
            >
              {selected
                ? [selected.buildingName, selected.name].filter(Boolean).join(' · ')
                : 'Choose a room'}{' '}
              ▾
            </Text>
          </Pressable>
          {onCancel ? (
            <Button
              label="Keep counting by hand"
              onPress={onCancel}
              disabled={busy}
              variant="secondary"
            />
          ) : null}
          {visibleRecords.length > 0 ? (
            <Button
              label={`Captures (${visibleRecords.length})`}
              onPress={() => setQueueOpen(true)}
              variant="secondary"
            />
          ) : null}
        </View>
        <View style={styles.center} pointerEvents="box-none">
          {permission === null ? (
            <ActivityIndicator
              accessibilityLabel="Checking camera access"
              color={theme.colors.aqua}
            />
          ) : null}
          {permission?.status === 'denied' ? (
            <StatePanel
              actionLabel={accessActionLabel(permission)}
              description={CAMERA_ACCESS_DESCRIPTION}
              onAction={() => void requestAccess()}
              title={CAMERA_ACCESS_OFF_TITLE}
            />
          ) : null}
          {cameraError !== null ? (
            <StatePanel
              title="Camera unavailable"
              description={cameraError}
              actionLabel="Try again"
              onAction={() => {
                setCameraError(null);
                setCameraKey((key) => key + 1);
              }}
              tone="error"
            />
          ) : null}
          {busy && !videoMode ? (
            <Card>
              <ActivityIndicator color={theme.colors.text} />
              <Text
                accessibilityLiveRegion="polite"
                style={[theme.typography.body, { color: theme.colors.text }]}
              >
                {video.state === 'processing'
                  ? 'Preparing your video…'
                  : status === 'looking_up'
                    ? 'Finding your item…'
                    : status === 'analyzing'
                      ? 'Reading your shelf…'
                      : status === 'saving'
                        ? 'Saving counts…'
                        : 'Capturing…'}
              </Text>
            </Card>
          ) : null}
        </View>
        <View style={styles.bottomBar}>
          {videoMode ? (
            <Card>
              <Text
                accessibilityLiveRegion="polite"
                style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
              >
                {video.state === 'starting'
                  ? 'Starting video…'
                  : `Recording · ${video.seconds}s / 12s`}
              </Text>
              <Button label="Stop recording" onPress={video.stop} />
            </Card>
          ) : null}
          {video.error ? (
            <Card>
              <Text
                accessibilityRole="alert"
                style={[theme.typography.body, { color: theme.colors.text }]}
              >
                {video.error}
              </Text>
            </Card>
          ) : null}
          {offline ? (
            <Card>
              <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
                Offline · Photos stay on this device until you reconnect.
              </Text>
            </Card>
          ) : null}
          {error !== null ? (
            <Card>
              <Text
                accessibilityRole="alert"
                style={[theme.typography.body, { color: theme.colors.text }]}
              >
                {error}
              </Text>
              <Button label="Try again" onPress={controller.clearError} variant="secondary" />
            </Card>
          ) : null}
          {barcode !== null ? (
            <Card>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                Barcode found · {barcode.code}
              </Text>
              <Text style={[theme.typography.title, { color: theme.colors.text }]}>
                {barcode.match?.name ?? 'Not stocked here'}
              </Text>
              {barcode.match !== null ? (
                <Button
                  label="View item"
                  onPress={() =>
                    router.push(toRouterHref({ screen: 'item', itemId: barcode.match?.id }))
                  }
                />
              ) : (
                <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                  Take a shelf photo to identify and add this item.
                </Text>
              )}
              <Button label="Scan another" onPress={reset} variant="quiet" />
            </Card>
          ) : null}
          <Text style={[theme.typography.body, styles.centered, { color: theme.colors.onNavy }]}>
            {selected
              ? 'Point at your supplies. Barcodes are detected automatically.'
              : 'Choose a room first so the capture is filed in the right place.'}
          </Text>
          <View style={styles.controls}>
            <Button
              disabled={busy || selected === undefined || hasResult || video.frames.length > 0}
              label="Gallery"
              onPress={() => void captureFromLibrary()}
              variant="secondary"
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Capture shelf"
              accessibilityHint="Tap for photo. Hold for video and release to stop."
              accessibilityState={{ disabled: !canCapture && !videoMode }}
              disabled={!canCapture && !videoMode}
              onPressIn={() => {
                longPressed.current = false;
              }}
              onLongPress={() => {
                if (canCapture) {
                  longPressed.current = true;
                  setCameraReady(false);
                  video.begin();
                }
              }}
              delayLongPress={350}
              onPressOut={() => {
                if (longPressed.current) video.stop();
              }}
              onPress={() => {
                if (!longPressed.current && camera.current && canCapture)
                  void captureFromCamera(camera.current);
              }}
              style={[
                styles.shutter,
                { borderColor: theme.colors.onNavy, opacity: canCapture || videoMode ? 1 : 0.5 },
              ]}
            >
              <View style={[styles.shutterFill, { backgroundColor: theme.colors.aqua }]} />
            </Pressable>
            <Button label="Info" onPress={() => setShowDisclosure(true)} variant="secondary" />
          </View>
          <Text style={[theme.typography.caption, styles.centered, { color: theme.colors.onNavy }]}>
            Tap for photo · Hold for video
          </Text>
        </View>
      </View>
      <ScreenModal
        visible={video.frames.length > 0}
        animationType="slide"
        onRequestClose={video.discard}
        presentationStyle="pageSheet"
      >
        <AppScreen>
          <ScrollView contentContainerStyle={styles.sheet}>
            <Text
              accessibilityRole="header"
              style={[theme.typography.title, { color: theme.colors.text }]}
            >
              Choose the clearest view
            </Text>
            <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
              Choose one view of this shelf to read. Keep the whole shelf in view so each item is
              counted once.
            </Text>
            {busy ? <ActivityIndicator accessibilityLabel="Reading selected view" /> : null}
            {error !== null ? (
              <StatePanel title="Could not keep this view" description={error} tone="error" />
            ) : null}
            {video.frames.map((frame, index) => (
              <Pressable
                key={frame.uri}
                accessibilityRole="button"
                accessibilityLabel={`Read video frame ${index + 1}`}
                disabled={busy}
                onPress={() => {
                  void controller.submitImage(frame.uri, 'camera', true).then((queued) => {
                    if (queued) video.discard();
                  });
                }}
              >
                <Image source={{ uri: frame.uri }} style={styles.frame} contentFit="contain" />
                <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                  Read this view
                </Text>
              </Pressable>
            ))}
            <Button
              label="Discard video"
              disabled={busy}
              onPress={video.discard}
              variant="secondary"
            />
          </ScrollView>
        </AppScreen>
      </ScreenModal>
      <ScreenModal
        visible={pickerOpen}
        animationType="slide"
        onRequestClose={() => setPickerOpen(false)}
        presentationStyle="pageSheet"
      >
        <AppScreen>
          <ScrollView contentContainerStyle={styles.sheet}>
            <Text
              accessibilityRole="header"
              style={[theme.typography.title, { color: theme.colors.text }]}
            >
              Choose a room
            </Text>
            {roomsLoading ? (
              <ActivityIndicator accessibilityLabel="Loading rooms" />
            ) : (
              <RoomPicker
                showBuilding
                error={roomsError}
                onRetry={onRetryRooms}
                onSelect={(id) => {
                  setRoomId(id);
                  setPickerOpen(false);
                }}
                rooms={rooms}
                selectedId={roomId}
              />
            )}
            <Button label="Close" onPress={() => setPickerOpen(false)} variant="secondary" />
          </ScrollView>
        </AppScreen>
      </ScreenModal>
      <ScreenModal
        visible={hasResult && onRead === undefined}
        animationType="slide"
        onRequestClose={() => {
          if (!busy) reset();
        }}
        presentationStyle="pageSheet"
      >
        <AppScreen>
          <ScreenHeader
            title="Your shelf photo"
            onBack={busy ? undefined : reset}
            backLabel="Close scan results"
          />
          <ScrollView contentContainerStyle={styles.sheet} keyboardShouldPersistTaps="handled">
            {controller.captureRecord && committed === null ? (
              failedPreviewId === controller.captureRecord.id ? (
                <StatePanel
                  title="Photo preview unavailable"
                  description="This capture's local photo is no longer available. Check the readings against the shelf, or discard this reading and take another photo."
                />
              ) : (
                <Image
                  source={{ uri: controller.captureRecord.privateFilePath }}
                  accessibilityLabel="Shelf photo being reviewed"
                  onError={() => setFailedPreviewId(controller.captureRecord!.id)}
                  style={styles.frame}
                  contentFit="contain"
                />
              )
            ) : null}
            <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
              {resultRoom ? `${resultRoom.buildingName} · ${resultRoom.name}` : 'Your shelf'}
            </Text>
            {error !== null ? (
              <StatePanel title="Could not save" description={error} tone="error" />
            ) : null}
            {changing && controller.captureRoomId ? (
              <ItemIdentityPicker
                scope={scope}
                roomId={controller.captureRoomId}
                currentUnit={changing.unit}
                quantity={changing.quantity}
                onPick={pickIdentity}
                onCancel={() => setChangingItem(null)}
              />
            ) : null}
            {reviewItems.length > 0 ? (
              <ReviewList
                added={added}
                canAddNew={canAddNew}
                canCommit={canCommit}
                committed={committed}
                items={reviewItems}
                onAddNew={() => void addUnmatched()}
                onClear={reset}
                onQuantityChange={setQuantity}
                onChangeItem={setChangingItem}
                onRemoveReading={controller.removeReading}
                onSave={() => void commitCount()}
                remaining={unresolvedCount(reviewItems)}
                saving={status === 'saving' || changingItem !== null}
                editing={editing}
                countAttempted={controller.countAttempted}
                onEdit={() => setEditing(true)}
              />
            ) : (
              <Card>
                <StatePanel
                  title="No readings to save"
                  description="Try a closer photo with the labels facing the camera."
                  tone="empty"
                />
                <Button label="Scan another shelf" onPress={reset} />
              </Card>
            )}
          </ScrollView>
        </AppScreen>
      </ScreenModal>
      <ScreenModal
        visible={queueOpen || showDisclosure}
        animationType="slide"
        onRequestClose={() => {
          setQueueOpen(false);
          setShowDisclosure(false);
        }}
        presentationStyle="pageSheet"
      >
        <AppScreen>
          <ScrollView contentContainerStyle={styles.sheet}>
            {queueOpen ? (
              <QueuePanel
                records={visibleRecords}
                onDiscard={(id) => void discardCapture(id)}
                onRetry={(id) => {
                  setQueueOpen(false);
                  void retryCapture(id);
                }}
              />
            ) : (
              <StatePanel title="Reading shelf photos" description={HOSTED_VISION_DISCLOSURE} />
            )}
            <Button
              label="Close"
              onPress={() => {
                setQueueOpen(false);
                setShowDisclosure(false);
              }}
              variant="secondary"
            />
          </ScrollView>
        </AppScreen>
      </ScreenModal>
    </AppScreen>
  );
}

const emptyLocations: MobileLocationsResponse = { buildings: [] };
const styles = StyleSheet.create({
  cameraScreen: { flex: 1 },
  topBar: { padding: 16, gap: 8, alignItems: 'center' },
  roomChip: { borderRadius: 24, paddingVertical: 12, paddingHorizontal: 20, minHeight: 44 },
  center: { flex: 1, justifyContent: 'center', padding: 20 },
  bottomBar: { padding: 20, gap: 12 },
  centered: { textAlign: 'center' },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 16,
  },
  shutter: { width: 80, height: 80, borderRadius: 40, borderWidth: 3, padding: 6 },
  shutterFill: { flex: 1, borderRadius: 34 },
  sheet: { padding: 20, gap: 20 },
  frame: { width: '100%', aspectRatio: 4 / 3, borderRadius: 16 },
});
