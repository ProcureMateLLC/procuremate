import type {
  MobileBarcodeMatch,
  MobileItemCreateResult,
  MobileScanAnalysis,
  MobileScanCommitReceipt,
} from '@procuremate/shared-types';
import { AppState } from 'react-native';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { createRoomItems, loadItemDetail } from '../../lib/api/inventory';
import { analyzeScanUpload, commitScanCount, lookupBarcode } from '../../lib/api/scan';
import {
  captureCameraImage,
  getCameraPermission,
  requestCameraPermission,
  type CameraCaptureHandle,
} from '../../lib/device/camera';
import type { DevicePermission } from '../../lib/device/device-permission';
import {
  getPhotoLibraryPermission,
  pickPhoto,
  requestPhotoLibraryPermission,
} from '../../lib/device/photo-library';
import { openDeviceSettings } from '../../lib/device/settings';
import {
  CaptureQueueOverflowError,
  type CaptureQueue,
  type CaptureQueueRecord,
} from '../../lib/offline/capture-queue';
import { getRuntimeCaptureQueue } from '../../lib/offline/runtime-capture-queue';
import type { MobileProductQueryScope } from '../../lib/query/query-key';
import { commitLines, isAddable, toReviewItems, type ScanReviewItem } from './presentation';

/** What the screen is currently doing, so it never shows two states at once. */
export type ScanStatus = 'idle' | 'capturing' | 'analyzing' | 'looking_up' | 'saving';

export interface ScanControllerDependencies {
  analyze: typeof analyzeScanUpload;
  commit: typeof commitScanCount;
  create: typeof createRoomItems;
  loadItem: typeof loadItemDetail;
  cameraPermission: () => Promise<DevicePermission>;
  lookup: typeof lookupBarcode;
  openSettings: () => Promise<void>;
  photoPermission: () => Promise<DevicePermission>;
  pickFromLibrary: typeof pickPhoto;
  queue: CaptureQueue;
  requestCameraAccess: () => Promise<DevicePermission>;
  requestPhotoAccess: () => Promise<DevicePermission>;
  takePicture: typeof captureCameraImage;
}

function defaultDependencies(): ScanControllerDependencies {
  return {
    analyze: analyzeScanUpload,
    commit: commitScanCount,
    create: createRoomItems,
    loadItem: loadItemDetail,
    cameraPermission: getCameraPermission,
    lookup: lookupBarcode,
    openSettings: openDeviceSettings,
    photoPermission: getPhotoLibraryPermission,
    pickFromLibrary: pickPhoto,
    queue: getRuntimeCaptureQueue(),
    requestCameraAccess: requestCameraPermission,
    requestPhotoAccess: requestPhotoLibraryPermission,
    takePicture: captureCameraImage,
  };
}

function messageFor(error: unknown): string {
  if (error instanceof CaptureQueueOverflowError) return error.message;
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const { message } = error as { message: unknown };
    if (typeof message === 'string' && message.trim() !== '') return message;
  }
  return 'Something went wrong. Try again.';
}

/**
 * Owns the Scan flow: a capture goes into the durable queue first, uploads, and
 * only then is read. Nothing here writes a count — the result is provisional
 * until an authorized commit path exists.
 */
export function useScanController({
  roomId,
  scope,
  dependencies,
  onInventoryChanged,
}: Readonly<{
  dependencies?: Partial<ScanControllerDependencies>;
  onInventoryChanged?: () => Promise<void>;
  roomId: string | null;
  scope: MobileProductQueryScope;
}>) {
  const deps = useMemo(
    () => ({ ...defaultDependencies(), ...dependencies }),
    // Device adapters and the runtime queue are process singletons; re-resolving
    // them per render would restart in-flight work.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [captureRoomId, setCaptureRoomId] = useState<string | null>(null);
  const barcodePending = useRef(false);
  const [status, setStatus] = useState<ScanStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [permission, setPermission] = useState<DevicePermission | null>(null);
  const [records, setRecords] = useState<readonly CaptureQueueRecord[]>([]);
  const [analysis, setAnalysis] = useState<MobileScanAnalysis | null>(null);
  const [reviewItems, setReviewItems] = useState<readonly ScanReviewItem[]>([]);
  const [barcode, setBarcode] = useState<MobileBarcodeMatch | null>(null);
  // The capture's durable replay key, kept so a save can be retried without
  // counting the shelf twice. Cleared with the rest of the reading.
  const [captureRecord, setCaptureRecord] = useState<CaptureQueueRecord | null>(null);
  const [captureKey, setCaptureKey] = useState<string | null>(null);
  const [committed, setCommitted] = useState<MobileScanCommitReceipt | null>(null);
  const [countAttempted, setCountAttempted] = useState(false);
  const commitAttempt = useRef<Parameters<typeof commitScanCount>[0] | null>(null);
  const createAttempts = useRef(
    new Map<string, { key: string; receipt?: MobileItemCreateResult }>(),
  );
  const [added, setAdded] = useState<MobileItemCreateResult | null>(null);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refreshQueue = useCallback(async () => {
    const current = await deps.queue.inspect(scope);
    if (mounted.current) setRecords(current);
    return current;
  }, [deps, scope]);

  // Recover anything a previous session left behind, then keep the visible queue
  // in step with the background orchestrator.
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        await deps.queue.recover(scope);
        if (!cancelled) await refreshQueue();
      } catch {
        // A queue read failure must not take the screen down; the panel simply
        // shows nothing and the next tick retries.
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 3_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [deps, refreshQueue, scope]);

  const checkPermission = useCallback(async () => {
    try {
      const current = await deps.cameraPermission();
      if (mounted.current) setPermission(current);
    } catch (caught) {
      if (mounted.current) setError(messageFor(caught));
    }
  }, [deps]);

  useEffect(() => {
    void Promise.resolve().then(checkPermission);
    const listener = AppState.addEventListener('change', (state) => {
      if (state === 'active') void checkPermission();
    });
    return () => listener.remove();
  }, [checkPermission]);

  const requestAccess = useCallback(async () => {
    try {
      if (permission?.canOpenSettings && !permission.canAskAgain) {
        await deps.openSettings();
        return;
      }
      const granted = await deps.requestCameraAccess();
      if (mounted.current) setPermission(granted);
    } catch (caught) {
      if (mounted.current) setError(messageFor(caught));
    }
  }, [deps, permission]);

  const refreshInventory = useCallback(async () => {
    await onInventoryChanged?.();
  }, [onInventoryChanged]);

  /** Queue a normalized image, then read it once the upload lands. */
  const submitImage = useCallback(
    async (
      sourceFilePath: string,
      source: 'camera' | 'photo_library',
      preserveSource = false,
    ): Promise<boolean> => {
      if (roomId === null) {
        setError('Choose a room before capturing.');
        return false;
      }
      setCaptureRoomId(roomId);
      setBarcode(null);
      setError(null);
      setStatus('analyzing');
      let queued = false;
      try {
        const record = await deps.queue.enqueue({
          context: { kind: 'capture_analysis', roomId, source },
          mime: 'image/jpeg',
          scope,
          sourceFilePath,
          ...(preserveSource ? { preserveSource: true } : {}),
        });
        queued = true;
        await refreshQueue();

        const uploaded = await waitForUpload(deps.queue, scope, record.id);
        if (uploaded === null) {
          // Still offline or retrying — the queue owns it now and the panel says so.
          if (mounted.current) setStatus('idle');
          return true;
        }

        const result = await deps.analyze({
          idempotencyKey: uploaded.idempotencyKey,
          uploadKey: uploaded.remoteKey,
          roomId,
        });
        if (!mounted.current) return true;
        setCaptureRecord(uploaded);
        setAnalysis(result);
        setReviewItems(toReviewItems(result));
        setCaptureKey(uploaded.idempotencyKey);
        setCommitted(null);
        setAdded(null);
        return true;
      } catch (caught) {
        if (mounted.current) setError(messageFor(caught));
        return queued;
      } finally {
        if (mounted.current) setStatus('idle');
        void refreshQueue();
      }
    },
    [deps, refreshQueue, roomId, scope],
  );

  const captureFromCamera = useCallback(
    async (camera: CameraCaptureHandle) => {
      setStatus('capturing');
      try {
        const image = await deps.takePicture(camera);
        await submitImage(image.uri, 'camera');
      } catch (caught) {
        if (mounted.current) {
          setError(messageFor(caught));
          setStatus('idle');
        }
      }
    },
    [deps, submitImage],
  );

  const captureFromLibrary = useCallback(async () => {
    setStatus('capturing');
    try {
      let access = await deps.photoPermission();
      if (access.status === 'denied' && access.canAskAgain)
        access = await deps.requestPhotoAccess();
      if (access.status === 'denied') {
        if (access.canOpenSettings) await deps.openSettings();
        throw new Error('Allow photo access in settings, then choose a photo again.');
      }
      const picked = await deps.pickFromLibrary();
      if (picked.status === 'cancelled') {
        if (mounted.current) setStatus('idle');
        return;
      }
      await submitImage(picked.image.uri, 'photo_library');
    } catch (caught) {
      if (mounted.current) {
        setError(messageFor(caught));
        setStatus('idle');
      }
    }
  }, [deps, submitImage]);

  const scanBarcode = useCallback(
    async (code: string) => {
      if (barcodePending.current) return;
      barcodePending.current = true;
      setStatus('looking_up');
      setError(null);
      try {
        const match = await deps.lookup(code);
        if (mounted.current) setBarcode(match);
      } catch (caught) {
        if (mounted.current) setError(messageFor(caught));
      } finally {
        barcodePending.current = false;
        if (mounted.current) setStatus('idle');
      }
    },
    [deps],
  );

  const setQuantity = useCallback((key: string, quantity: number | null) => {
    if (commitAttempt.current) return;
    setReviewItems((items) =>
      items.map((item) => (item.key === key ? { ...item, quantity } : item)),
    );
  }, []);

  const removeReading = useCallback((key: string) => {
    if (commitAttempt.current) return;
    setReviewItems((items) => items.filter((item) => item.key !== key));
  }, []);

  const setIdentity = useCallback(
    (key: string, choice: { id: string | null; name: string; unit: string }) => {
      if (commitAttempt.current) return;
      setReviewItems((items) =>
        items.map((item) =>
          item.key === key
            ? {
                ...item,
                name: choice.name,
                unit: choice.unit,
                suggestion:
                  choice.id === null
                    ? null
                    : { id: choice.id, name: choice.name, score: 1, via: 'name' as const },
              }
            : item,
        ),
      );
    },
    [],
  );

  const retryCapture = useCallback(
    async (id: string) => {
      setError(null);
      setStatus('analyzing');
      try {
        const record = (await deps.queue.inspect(scope)).find((candidate) => candidate.id === id);
        if (
          record?.status === 'uploaded_pending_analysis' &&
          record.remoteKey &&
          record.context.kind === 'capture_analysis'
        ) {
          const saved = record.confirmedCount;
          const result: MobileScanAnalysis = saved
            ? {
                engine: saved.engine,
                items: saved.items.map((item) => ({
                  name: item.name,
                  quantity: item.quantity,
                  unit: item.unit,
                  countConfidence: item.countConfidence,
                  codes: item.codes,
                  brand: null,
                  suggestion: { id: item.inventoryItemId, name: item.name, score: 1, via: 'name' },
                })),
              }
            : await deps.analyze({
                idempotencyKey: record.idempotencyKey,
                uploadKey: record.remoteKey,
                roomId: record.context.roomId,
              });
          if (mounted.current) {
            setCaptureRoomId(record.context.roomId);
            setCaptureRecord(record);
            setAnalysis(result);
            const restored = toReviewItems(result).map((item, index) => ({
              ...item,
              key: saved?.items[index]?.key ?? item.key,
            }));
            setReviewItems(restored);
            commitAttempt.current = saved
              ? {
                  idempotencyKey: saved.requestId,
                  roomId: saved.roomId,
                  lines: commitLines(restored),
                }
              : null;
            setCountAttempted(saved !== undefined);
            setCaptureKey(record.idempotencyKey);
            setCommitted(null);
            setAdded(null);
          }
        } else await deps.queue.retry(scope, id);
        await refreshQueue();
      } catch (caught) {
        if (mounted.current) setError(messageFor(caught));
      } finally {
        if (mounted.current) setStatus('idle');
      }
    },
    [deps, refreshQueue, scope],
  );

  const discardCapture = useCallback(
    async (id: string) => {
      await deps.queue.discard(scope, id);
      await refreshQueue();
    },
    [deps, refreshQueue, scope],
  );

  /**
   * Save the confirmed count.
   *
   * Only lines the person gave a number to AND that matched stock in this room
   * are sent; the rest stay on screen so nothing disappears silently. The
   * capture's replay key rides along, so a save retried after a lost response
   * settles on the original receipt instead of counting the shelf again.
   */
  const commitCount = useCallback(async (): Promise<MobileScanCommitReceipt | null> => {
    if (captureRoomId === null) {
      setError('Choose a room before saving.');
      return null;
    }
    if (captureKey === null) {
      setError('Take a photo before saving.');
      return null;
    }
    const lines = commitLines(reviewItems);
    if (lines.length !== reviewItems.length || lines.length === 0) {
      setError('Give every item a count and match or add new items before saving.');
      return null;
    }

    if (new Set(lines.map((line) => line.inventory_item_id)).size !== lines.length) {
      setError(
        'Two readings name the same item. Remove the duplicate reading or correct its item before saving.',
      );
      return null;
    }
    commitAttempt.current ??= {
      idempotencyKey: `${captureKey}:commit`,
      roomId: captureRoomId,
      lines,
    };
    setError(null);
    setStatus('saving');
    let persisted = countAttempted;
    try {
      if (!captureRecord || !analysis)
        throw new Error('The capture source is missing. Reopen the capture before saving.');
      const confirmed = await deps.queue.confirmCount(scope, captureRecord.id, {
        roomId: captureRoomId,
        requestId: `${captureKey}:commit`,
        engine: analysis.engine,
        items: reviewItems.map((item) => ({
          key: item.key,
          name: item.name,
          unit: item.unit,
          quantity: item.quantity!,
          inventoryItemId: item.suggestion!.id,
          codes: item.codes,
          countConfidence: item.countConfidence,
        })),
      });
      persisted = true;
      if (mounted.current) {
        setCaptureRecord(confirmed);
        setCountAttempted(true);
      }
      const receipt = await deps.commit(commitAttempt.current);
      if (mounted.current) setCommitted(receipt);
      await deps.queue.completeAnalysis(scope, captureRecord.id).catch(() => undefined);
      // A refresh failure cannot turn a known successful count into another save.
      await refreshInventory().catch(() => undefined);
      return receipt;
    } catch (caught) {
      if (!persisted) commitAttempt.current = null;
      if (mounted.current) setError(messageFor(caught));
      return null;
    } finally {
      if (mounted.current) setStatus('idle');
    }
  }, [
    captureKey,
    deps,
    reviewItems,
    captureRoomId,
    refreshInventory,
    captureRecord,
    analysis,
    scope,
    countAttempted,
  ]);

  /** Resolve unrecognized labels at zero stock, then let the person review
   * the actual catalog identity/unit before the same absolute count commit. */
  const addUnmatched = useCallback(async (): Promise<MobileItemCreateResult | null> => {
    if (commitAttempt.current) return null;
    if (captureRoomId === null || captureKey === null) {
      setError('Take a photo in a room before matching items.');
      return null;
    }
    const pending = reviewItems.filter(isAddable);
    if (pending.length === 0) {
      setError('Enter a count for at least one new item.');
      return null;
    }
    const lines = pending.map((item) => ({ display_name: item.name, quantity: 0 }));
    const payload = JSON.stringify([captureKey, captureRoomId, lines]);
    let attempt = createAttempts.current.get(payload);
    if (!attempt) {
      attempt = { key: `${captureKey}:resolve:${createAttempts.current.size}` };
      createAttempts.current.set(payload, attempt);
    }
    setError(null);
    setStatus('saving');
    try {
      attempt.receipt ??= await deps.create({
        roomId: captureRoomId,
        lines,
        requestKey: attempt.key,
      });
      const resolved = new Map<string, ScanReviewItem>();
      for (const [index, reading] of pending.entries()) {
        const id = attempt.receipt.item_ids[index];
        if (!id) throw new Error('Could not resolve the item. Try again.');
        const { item } = await deps.loadItem(id);
        if (item.id !== id || item.room?.id !== captureRoomId)
          throw new Error('The resolved item is no longer in this room. Choose the item again.');
        resolved.set(reading.key, {
          ...reading,
          name: item.displayName,
          unit: item.unit ?? 'each',
          suggestion: { id, name: item.displayName, score: 1, via: 'name' },
        });
      }
      if (mounted.current) {
        setAdded(attempt.receipt);
        setReviewItems((items) => items.map((item) => resolved.get(item.key) ?? item));
      }
      await refreshInventory();
      return attempt.receipt;
    } catch (caught) {
      if (mounted.current) setError(messageFor(caught));
      return null;
    } finally {
      if (mounted.current) setStatus('idle');
    }
  }, [captureKey, deps, reviewItems, captureRoomId, refreshInventory]);

  const clearResult = useCallback(() => {
    if (captureRecord !== null) {
      void deps.queue
        .completeAnalysis(scope, captureRecord.id)
        .then(refreshQueue)
        .catch(() => undefined);
    }
    setCaptureRecord(null);
    setCaptureRoomId(null);
    setAnalysis(null);
    setReviewItems([]);
    setBarcode(null);
    setError(null);
    setCaptureKey(null);
    setCommitted(null);
    setAdded(null);
    createAttempts.current.clear();
    commitAttempt.current = null;
    setCountAttempted(false);
  }, [captureRecord, deps, refreshQueue, scope]);

  return {
    added,
    addUnmatched,
    analysis,
    barcode,
    captureFromCamera,
    submitImage,
    captureRoomId,
    captureRecord,
    clearError: () => setError(null),
    captureFromLibrary,
    clearResult,
    commitCount,
    committed,
    countAttempted,
    discardCapture,
    error,
    permission,
    records,
    requestAccess,
    retryCapture,
    reviewItems,
    scanBarcode,
    setQuantity,
    setIdentity,
    removeReading,
    status,
  };
}

type UploadedRecord = CaptureQueueRecord & { remoteKey: string };

/**
 * Waits briefly for the orchestrator to finish this capture's upload. Returns
 * null when it has not landed yet — the capture stays queued rather than being
 * lost, and the person is told it is still sending.
 */
async function waitForUpload(
  queue: CaptureQueue,
  scope: MobileProductQueryScope,
  id: string,
  attempts = 40,
): Promise<UploadedRecord | null> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const records = await queue.inspect(scope);
    const record = records.find((candidate) => candidate.id === id);
    if (record === undefined) return null;
    if (record.status === 'uploaded_pending_analysis' && record.remoteKey !== null) {
      return { ...record, remoteKey: record.remoteKey };
    }
    if (record.status === 'failed') return null;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return null;
}
