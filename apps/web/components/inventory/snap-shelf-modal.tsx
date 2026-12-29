'use client';

import { useEffect, useRef, useState } from 'react';
import type { CountConfidence } from '@procuremate/shared-types';
import type { CountSource } from '@/lib/vision/count';
import { I } from '@/components/design/icons';
import { LocationPicker } from '@/components/inventory/location-picker';
import { Tooltip } from '@/components/ui/tooltip';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { downscaleImageFile } from '@/lib/images/downscale';
import { isLikelyBlurry, measureFileSharpness } from '@/lib/images/sharpness';
import { uploadForProcessing } from '@/lib/uploads/client';
import { BASE64_BODY_BUDGET_BYTES, chunkBySize } from '@/lib/uploads/limits';
import { mergeSameShelfDetections } from '@/lib/vision/same-shelf';

interface CatalogSuggestion {
  id: string;
  name: string;
  score: number;
  via: 'code' | 'alias' | 'name';
}

interface DetectedItem {
  name: string;
  quantity: number | null;
  unit: string;
  brand?: string | null;
  /** Canonical product codes (UPC/GTIN/NDC) read off the label. */
  codes?: string[];
  /** Best catalog match (code-first, then fuzzy name), or null. */
  suggestion?: CatalogSuggestion | null;
  /** `low` when the model couldn't confidently count this — flag it to check. */
  count_confidence?: CountConfidence | null;
  /** `detector_confirmed` when two independent models agreed on the count. */
  count_source?: CountSource | null;
}

/** One item as the scan endpoints return it (photo-scan / batch-scan). */
interface ScanApiItem {
  name?: string;
  product_name?: string;
  quantity: number | null;
  unit?: string;
  unit_name?: string | null;
  brand?: string | null;
  visible_codes?: string[];
  canonical_codes?: string[];
  suggestion?: CatalogSuggestion | null;
  count_confidence?: CountConfidence | null;
  count_source?: CountSource | null;
}

/** Normalize a scan endpoint item to a DetectedItem. An exact CODE match or a
 *  learned ALIAS (a wording a reviewer already mapped to this product) is
 *  authoritative, so adopt the catalog name (the save step matches by name).
 *  Exported for unit testing — a wrong branch here writes stock under the wrong
 *  product. */
export function toDetected(it: ScanApiItem): DetectedItem {
  const suggestion = it.suggestion ?? null;
  const detectedName = it.name ?? it.product_name ?? '';
  const name =
    suggestion?.via === 'code' || suggestion?.via === 'alias' ? suggestion.name : detectedName;
  return {
    name,
    quantity: it.quantity,
    unit: it.unit ?? it.unit_name ?? 'each',
    brand: it.brand ?? null,
    codes: [...new Set([...(it.canonical_codes ?? []), ...(it.visible_codes ?? [])])],
    suggestion,
    count_confidence: it.count_confidence ?? null,
    count_source: it.count_source ?? null,
  };
}

interface ApiResponse<T> {
  ok: boolean;
  data?: T;
  error?: { message: string; code?: string };
}

interface BatchReadResult {
  items: DetectedItem[];
  readCount: number;
  failedCount: number;
  lastError: string | null;
}

// 'grouping' sits between picking several photos and reading them: the user
// says whether they show ONE shelf (merge counts) or different shelves (keep
// them separate). Merging the wrong way silently miscounts, so it is an
// explicit choice, never a guess (PM-421).
// 'blurry' parks obviously-unsharp photos BEFORE anything is uploaded: bad
// input is where scan failures cluster, and the model returns confident
// nonsense rather than degrading (PM-420). A nudge, not a gate — "Scan anyway"
// always proceeds.
type Stage =
  'choose' | 'grouping' | 'blurry' | 'capturing' | 'parsing' | 'review' | 'saving' | 'done';

/** Shown at the moment of capture, not buried in a sheet elsewhere (PM-420). */
const CAPTURE_TIP =
  'Stand back so the whole shelf is in frame, hold the camera square to it, and get some light on it.';

/** Photos parked by the blur nudge, with everything needed to resume. */
interface BlurryPending {
  files: File[];
  /** The grouping answer (multi-photo), carried through the nudge. */
  sameShelf: boolean | null;
  blurryCount: number;
  /** Where the photos came from — retake reopens the camera for live shots. */
  origin: 'camera' | 'files';
}

/**
 * Most photos read in one batch. Bounds the base64 batch-scan body and the
 * vision cost per round; anything past this is reported, never dropped quietly.
 */
const MAX_PHOTOS = 12;

/** Browser-side base64 of an image file (for the JSON batch-scan endpoint). */
async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

// Image archival now happens SERVER-SIDE inside the scan routes (photo-scan,
// batch-scan) via lib/storage/archive-scan — guaranteed in the same
// request that scans the image, observable on failure. The old client-side
// best-effort persistUpload/persistFiles/persistFrames calls were removed so the
// archive can't be silently lost to a dropped background fetch.

/**
 * Sample a recorded video into JPEG frames in the browser (seek → draw to a
 * canvas), so batch-scan can read each frame without server-side ffmpeg.
 * Caps at `maxFrames` taken every `intervalS` seconds.
 */
async function sampleVideoFrames(
  file: File,
  maxFrames = 8,
  intervalS = 2,
): Promise<{ image_base64: string; frame_time_ms: number }[]> {
  const url = URL.createObjectURL(file);
  try {
    const video = document.createElement('video');
    video.src = url;
    video.muted = true;
    video.preload = 'auto';
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error('Unreadable video'));
    });

    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const times: number[] = [];
    for (let t = 0; t < duration && times.length < maxFrames; t += intervalS) times.push(t);
    if (times.length === 0) times.push(0); // a still / 0-length clip → one frame

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const frames: { image_base64: string; frame_time_ms: number }[] = [];
    for (const t of times) {
      await new Promise<void>((resolve) => {
        video.onseeked = () => resolve();
        video.currentTime = t;
      });
      if (!ctx || !video.videoWidth) continue;
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      ctx.drawImage(video, 0, 0);
      const b64 = canvas.toDataURL('image/jpeg', 0.8).split(',')[1];
      if (b64) frames.push({ image_base64: b64, frame_time_ms: Math.round(t * 1000) });
    }
    return frames;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function SnapShelfModal({
  open,
  onClose,
  initialFiles = null,
  defaultLocationId = null,
}: {
  open: boolean;
  onClose: () => void;
  // When the modal is opened with photos already chosen (e.g. the room page
  // upload button), skip the chooser and read them straight away.
  initialFiles?: File[] | null;
  // Pre-select the destination location (e.g. opened from a room page).
  defaultLocationId?: string | null;
}) {
  const [stage, setStage] = useState<Stage>('choose');
  const [items, setItems] = useState<DetectedItem[]>([]);
  const [locationId, setLocationId] = useState<string | null>(defaultLocationId);
  const [error, setError] = useState<string | null>(null);
  // Not an error — the scan worked, but it didn't cover everything picked. Sits
  // on the review screen, where the gap is what you'd otherwise miss.
  const [notice, setNotice] = useState<string | null>(null);
  // What the same-shelf merge did, said out loud on the review screen — a
  // combined result must never quietly return a number (PM-421).
  const [combineNote, setCombineNote] = useState<string | null>(null);
  // Photos picked but not yet read — parked while the user answers the
  // same-shelf question.
  const [pendingFiles, setPendingFiles] = useState<File[] | null>(null);
  // Photos parked by the pre-upload blur nudge (PM-420).
  const [blurryPending, setBlurryPending] = useState<BlurryPending | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // Guards against re-parsing the same handed-in photos on every render.
  const parsedInitial = useRef<File[] | null>(null);

  // State resets are adjusted during render on the close transition (the
  // documented pattern — react-hooks/set-state-in-effect); the camera stream
  // and the initial-files ref are torn down in the effect below, where side
  // effects belong.
  const [prevReset, setPrevReset] = useState<{ open: boolean; locationId: string | null }>({
    open,
    locationId: defaultLocationId,
  });
  if (prevReset.open !== open || prevReset.locationId !== defaultLocationId) {
    setPrevReset({ open, locationId: defaultLocationId });
    if (!open) {
      setStage('choose');
      setItems([]);
      setLocationId(defaultLocationId);
      setError(null);
      setNotice(null);
      setCombineNote(null);
      setPendingFiles(null);
      setBlurryPending(null);
    }
  }
  useEffect(() => {
    if (!open) {
      parsedInitial.current = null;
      stopStream();
    }
  }, [open]);

  useEffect(() => {
    if (open && initialFiles?.length && parsedInitial.current !== initialFiles) {
      parsedInitial.current = initialFiles;
      if (initialFiles.length === 1) void parseImage(initialFiles[0]!);
      else choosePhotos(initialFiles);
    }
    // parseImage/parseImages are stable for the modal's lifetime; only re-run on
    // open/files.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialFiles]);

  function stopStream() {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }

  // Several photos picked → ask the one question the merge rule depends on
  // before anything is read.
  function choosePhotos(files: File[]) {
    setPendingFiles(files);
    setError(null);
    setStage('grouping');
  }

  // Land the pooled rows on the review screen; when the user said "one shelf",
  // fold duplicates with the same rule the video path uses and say what happened.
  function showReview(detected: DetectedItem[], sameShelf: boolean, photoCount: number) {
    if (sameShelf && photoCount > 1) {
      const { items: combined, merged } = mergeSameShelfDetections(detected);
      setCombineNote(
        `Combined from ${photoCount} photos — ${
          merged > 0
            ? `where the same product appeared more than once, the highest count was kept (${merged} duplicate ${merged === 1 ? 'row' : 'rows'} folded in).`
            : 'no product appeared in more than one photo.'
        }`,
      );
      setItems(combined);
    } else {
      setItems(detected);
    }
    setStage('review');
  }

  async function parseImage(
    rawFile: File,
    opts: { skipBlurCheck?: boolean; origin?: 'camera' | 'files' } = {},
  ) {
    setStage('parsing');
    setError(null);
    setNotice(null);
    setCombineNote(null);
    // Millisecond local check before any upload or paid inference: an
    // obviously-unsharp photo gets a retake prompt instead of a confident
    // wrong answer. "Scan anyway" re-enters with skipBlurCheck (PM-420).
    if (!opts.skipBlurCheck && isLikelyBlurry(await measureFileSharpness(rawFile))) {
      setBlurryPending({
        files: [rawFile],
        sameShelf: null,
        blurryCount: 1,
        origin: opts.origin ?? 'files',
      });
      setStage('blurry');
      return;
    }
    // Shrink the photo client-side first: full-res phone shots blow past the
    // serverless body limit and 413 (which the user only sees as "network error").
    const file = await downscaleImageFile(rawFile);
    const scan = await readShelf(file);
    if (scan.kind === 'ok') {
      setItems(scan.items);
      setStage('review');
      return;
    }
    setError(scan.message);
    setStage('choose');
  }

  // One paid read per image. A lost or failed reply must not trigger another
  // provider request through the compatibility photo-parse route.
  async function readShelf(
    file: File,
  ): Promise<{ kind: 'ok'; items: DetectedItem[] } | { kind: 'error'; message: string }> {
    try {
      // Sends inline when small, direct-to-Storage when the function body limit
      // would otherwise kill it at the edge.
      const res = await uploadForProcessing({
        file,
        resource: 'shelf-photo',
        endpoint: '/api/inventory/photo-scan',
      });
      const body = (await res.json()) as ApiResponse<{ items: ScanApiItem[] }>;
      if (res.ok && body.ok && body.data) {
        return { kind: 'ok', items: body.data.items.map(toDetected) };
      }
      return { kind: 'error', message: body.error?.message ?? `Request failed (${res.status})` };
    } catch (err) {
      // Report the real reason (too large / storage / connection) instead of
      // blaming the network for everything.
      return {
        kind: 'error',
        message: err instanceof Error ? err.message : 'Network error — please try again.',
      };
    }
  }

  // Multi-image scan: one read per image, pooled into the same review table.
  // Keep successful groups and name the coverage gap if another group fails.
  async function parseImages(
    files: File[],
    sameShelf: boolean,
    opts: { skipBlurCheck?: boolean } = {},
  ) {
    setStage('parsing');
    setError(null);
    setNotice(null);
    setCombineNote(null);
    // Same pre-upload nudge as the single-photo path, over the photos that
    // will actually be read. One blurry shot in a batch is worth a pause —
    // its wrong rows pool into the same review table as the good ones.
    if (!opts.skipBlurCheck) {
      const scores = await Promise.all(
        files.slice(0, MAX_PHOTOS).map((f) => measureFileSharpness(f)),
      );
      const blurryCount = scores.filter((s) => isLikelyBlurry(s)).length;
      if (blurryCount > 0) {
        setBlurryPending({ files, sameShelf, blurryCount, origin: 'files' });
        setStage('blurry');
        return;
      }
    }
    // Over the cap, the extras used to be dropped in silence — you'd walk a room,
    // snap 30 shelves, and get a review table that looks complete but isn't. Say
    // how many didn't make it so the rest can go in a second round.
    const limitNotice =
      files.length > MAX_PHOTOS
        ? `Only the first ${MAX_PHOTOS} photos were selected — the other ${files.length - MAX_PHOTOS} weren't included. Upload those next.`
        : null;
    // Downscale every image before upload (see parseImage) — also keeps the base64
    // batch-scan body well under the request-size cap.
    const capped = await Promise.all(files.slice(0, MAX_PHOTOS).map((f) => downscaleImageFile(f)));
    const batch = await readBatch(capped);
    if (batch.readCount > 0) {
      setNotice(
        [
          limitNotice,
          batch.failedCount > 0
            ? `Read ${batch.readCount} of ${capped.length} photos. ${batch.failedCount} could not be read, so some shelves may be missing. Try those photos again.`
            : null,
        ]
          .filter(Boolean)
          .join(' ') || null,
      );
      showReview(batch.items, sameShelf, batch.readCount);
      return;
    }
    setError(batch.lastError ?? 'Could not read those images. Try again.');
    setStage('choose');
  }

  // POST several base64 frames to /api/inventory/batch-scan. Maps the richer
  // VisionItems back to the modal's review rows. Shared by multi-image upload and
  // video (the client samples a video into frames — no server-side ffmpeg).
  async function readBatchFrames(
    frames: { image_base64: string; mime?: string; frame_time_ms?: number }[],
    source: 'image_batch_upload' | 'video_upload',
  ): Promise<BatchReadResult> {
    // One request per group of frames that fits the function body limit. Sending
    // all of them at once is what used to fail: a dozen base64 frames is ~15 MB,
    // which the edge rejects outright — so scanning 3+ shelves at a time never
    // reached the server at all.
    const groups = chunkBySize(frames, (f) => f.image_base64.length, BASE64_BODY_BUDGET_BYTES);

    const result: BatchReadResult = { items: [], readCount: 0, failedCount: 0, lastError: null };

    for (const group of groups) {
      // Photos larger than this are routed to readShelf before batching. A
      // sampled video frame has no Storage path; report it instead of issuing
      // a request the platform will reject before the handler runs.
      if (group.some((frame) => frame.image_base64.length > BASE64_BODY_BUDGET_BYTES)) {
        result.failedCount += group.length;
        result.lastError = 'A video frame was too large to read. Try a lower-resolution video.';
        continue;
      }
      try {
        const res = await fetch('/api/inventory/batch-scan', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ images: group, source }),
        });
        const body = (await res.json()) as ApiResponse<{ items: ScanApiItem[] }>;
        if (res.ok && body.ok && body.data) {
          result.items.push(...body.data.items.map(toDetected));
          result.readCount += group.length;
          continue;
        }
        result.lastError = body.error?.message ?? `Request failed (${res.status})`;
      } catch {
        result.lastError = 'Network error — please try again.';
      }
      result.failedCount += group.length;
    }

    return result;
  }

  async function readBatch(files: File[]): Promise<BatchReadResult> {
    // Decide transport before any paid read. A large image may fit multipart or
    // need Storage, but it must never first fail a base64 batch and be read twice.
    const batchFiles: File[] = [];
    const largeFiles: File[] = [];
    for (const file of files) {
      const base64Size = Math.ceil(file.size / 3) * 4;
      (base64Size > BASE64_BODY_BUDGET_BYTES ? largeFiles : batchFiles).push(file);
    }
    const frames: { image_base64: string; mime: string }[] = [];
    let failedCount = 0;
    let lastError: string | null = null;
    for (const file of batchFiles) {
      try {
        frames.push({ image_base64: await fileToBase64(file), mime: file.type || 'image/jpeg' });
      } catch {
        failedCount += 1;
        lastError = `Could not open ${file.name}. Try that photo again.`;
      }
    }
    const result = await readBatchFrames(frames, 'image_batch_upload');
    result.failedCount += failedCount;
    result.lastError ??= lastError;
    for (const file of largeFiles) {
      const scan = await readShelf(file);
      if (scan.kind === 'ok') {
        result.items.push(...scan.items);
        result.readCount += 1;
      } else {
        result.failedCount += 1;
        result.lastError = scan.message;
      }
    }
    return result;
  }

  // Sample a recorded video into frames client-side (no server ffmpeg), then run
  // them through batch-scan. Falls back to an error on an unreadable video.
  async function parseVideo(file: File) {
    setStage('parsing');
    setError(null);
    setNotice(null);
    setCombineNote(null);
    let frames: { image_base64: string; frame_time_ms: number }[];
    try {
      frames = await sampleVideoFrames(file);
    } catch {
      setError('Could not read that video. Try another file.');
      setStage('choose');
      return;
    }
    if (frames.length === 0) {
      setError('No frames could be read from that video.');
      setStage('choose');
      return;
    }
    const batch = await readBatchFrames(frames, 'video_upload');
    if (batch.items.length > 0) {
      // batch-scan merges per REQUEST; a long clip split across two requests
      // would still double-count a product seen in both. Fold the pooled rows
      // once more with the same rule (a no-op when one request covered it).
      setItems(mergeSameShelfDetections(batch.items).items);
      if (batch.failedCount > 0) {
        setNotice(
          `Read ${batch.readCount} of ${frames.length} video frames. ${batch.failedCount} could not be read, so items may be missing. Check the counts or try a clearer video.`,
        );
      }
      setStage('review');
      return;
    }
    setError(batch.lastError ?? 'No items detected in that video.');
    setStage('choose');
  }

  async function startCamera() {
    setStage('capturing');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
    } catch {
      setError('Camera permission denied or unavailable.');
      setStage('choose');
    }
  }

  async function snapPhoto() {
    const video = videoRef.current;
    if (!video) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, 'image/png', 0.9);
    });
    if (!blob) return;
    stopStream();
    const file = new File([blob], 'snap.png', { type: 'image/png' });
    await parseImage(file, { origin: 'camera' });
  }

  // "Retake" from the blur nudge: live shots reopen the camera, picked files
  // go back to the chooser.
  function retakeBlurry() {
    const origin = blurryPending?.origin;
    setBlurryPending(null);
    if (origin === 'camera') void startCamera();
    else setStage('choose');
  }

  // "Scan anyway" from the blur nudge: the check is advice, not a gate — some
  // rooms are dim and some shelves can't be shot straight on. Resume exactly
  // where the nudge interrupted, skipping the re-check.
  function scanBlurryAnyway() {
    const pending = blurryPending;
    setBlurryPending(null);
    if (!pending) return;
    if (pending.files.length === 1) {
      void parseImage(pending.files[0]!, { skipBlurCheck: true, origin: pending.origin });
    } else {
      void parseImages(pending.files, pending.sameShelf ?? false, { skipBlurCheck: true });
    }
  }

  async function commit() {
    if (
      items.some(
        (item) =>
          item.quantity === null || !Number.isSafeInteger(item.quantity) || item.quantity < 0,
      )
    ) {
      setError('Enter a whole-number quantity for every item before adding to inventory.');
      return;
    }
    setStage('saving');
    try {
      const res = await fetch('/api/inventory/bulk-insert', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items, location_id: locationId }),
      });
      const body = (await res.json()) as ApiResponse<{
        inserted: number;
      }>;
      if (!res.ok || !body.ok) {
        setError(body.error?.message ?? 'Could not save items.');
        setStage('review');
        return;
      }
      setStage('done');
    } catch {
      // A network failure must not strand the modal on "Saving items…" forever.
      setError('Network error — please try again.');
      setStage('review');
    }
  }

  function updateItem(idx: number, patch: Partial<DetectedItem>) {
    setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
  }

  function removeItem(idx: number) {
    setItems((prev) => prev.filter((_, i) => i !== idx));
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-[560px]" hideClose>
        <DialogHeader className="flex-row items-center justify-between space-y-0">
          <DialogTitle id="snap-shelf-title">Snap a shelf</DialogTitle>
          <Tooltip label="Close">
            <DialogClose
              aria-label="Close"
              className="inline-flex h-6 w-6 items-center justify-center rounded-sm border-0 bg-transparent text-card-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {I.x}
            </DialogClose>
          </Tooltip>
        </DialogHeader>

        {error && (
          <div role="alert" className="mt-3 text-danger">
            {error}
          </div>
        )}

        {stage === 'choose' && (
          <div style={{ marginTop: 16, display: 'grid', gap: 12 }}>
            <label
              className="pm-btn is-aqua"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                justifyContent: 'center',
                cursor: 'pointer',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                {I.camera}Upload picture(s)
              </span>
              <input
                aria-label="Upload pictures"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  const files = e.target.files ? Array.from(e.target.files) : [];
                  // Reset the value so re-selecting the same file re-fires onChange.
                  // Re-picking an identical file is otherwise suppressed (the common
                  // trigger is iOS naming every camera shot "image.jpg"), so without
                  // this a repeat pick reads as "no change" and is silently dropped.
                  e.target.value = '';
                  if (files.length === 1) void parseImage(files[0]!);
                  else if (files.length > 1) choosePhotos(files);
                }}
              />
            </label>
            <button
              type="button"
              className="pm-btn"
              onClick={() => void startCamera()}
              style={{ borderColor: 'var(--pm-line)' }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                {I.camera}Take a photo
              </span>
            </button>
            <label
              className="pm-btn"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                justifyContent: 'center',
                cursor: 'pointer',
                borderColor: 'var(--pm-line)',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                {I.camera}Upload a video
              </span>
              <input
                aria-label="Upload a video"
                type="file"
                accept="video/*"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  // Reset the value so re-picking the same file re-fires onChange.
                  e.target.value = '';
                  if (f) void parseVideo(f);
                }}
              />
            </label>
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--pm-ink-3)', textAlign: 'center' }}>
              {CAPTURE_TIP}
            </p>
          </div>
        )}

        {stage === 'blurry' && blurryPending && (
          <div style={{ marginTop: 16, display: 'grid', gap: 12 }}>
            <p role="alert" style={{ margin: 0, fontWeight: 600 }}>
              {blurryPending.files.length === 1
                ? 'That photo looks too blurry to read.'
                : `${blurryPending.blurryCount} of ${blurryPending.files.length} photos look too blurry to read.`}
            </p>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--pm-ink-2)' }}>
              Blurry photos come back with wrong items and wrong counts. {CAPTURE_TIP}
            </p>
            <button
              type="button"
              className="pm-btn is-aqua"
              style={{ justifyContent: 'center' }}
              onClick={retakeBlurry}
            >
              {blurryPending.files.length === 1 ? 'Retake the photo' : 'Choose different photos'}
            </button>
            <button
              type="button"
              className="pm-btn"
              style={{ justifyContent: 'center', borderColor: 'var(--pm-line)' }}
              onClick={scanBlurryAnyway}
            >
              Scan anyway
            </button>
          </div>
        )}

        {stage === 'grouping' && pendingFiles && (
          <div style={{ marginTop: 16, display: 'grid', gap: 12 }}>
            <p style={{ margin: 0 }}>
              You picked {pendingFiles.length} photos. Are they all of the{' '}
              <strong>same shelf</strong>?
            </p>
            <button
              type="button"
              className="pm-btn is-aqua"
              style={{ justifyContent: 'center' }}
              onClick={() => void parseImages(pendingFiles, true)}
            >
              Same shelf — combine into one count
            </button>
            <div style={{ fontSize: 12, color: 'var(--pm-ink-3)', marginTop: -6 }}>
              Several angles of one shelf. Where the same product shows up in more than one photo,
              the highest count wins — nothing is counted twice.
            </div>
            <button
              type="button"
              className="pm-btn"
              style={{ justifyContent: 'center', borderColor: 'var(--pm-line)' }}
              onClick={() => void parseImages(pendingFiles, false)}
            >
              Different shelves — count each photo separately
            </button>
            <button
              type="button"
              className="pm-btn is-ghost"
              style={{ justifyContent: 'center' }}
              onClick={() => {
                setPendingFiles(null);
                setStage('choose');
              }}
            >
              Back
            </button>
          </div>
        )}

        {stage === 'capturing' && (
          <div style={{ marginTop: 16 }}>
            <video ref={videoRef} playsInline muted style={{ width: '100%', borderRadius: 8 }} />
            <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--pm-ink-3)' }}>
              {CAPTURE_TIP}
            </p>
            <button
              type="button"
              className="pm-btn is-aqua"
              onClick={() => void snapPhoto()}
              style={{ marginTop: 12 }}
            >
              Capture
            </button>
          </div>
        )}

        {stage === 'parsing' && <p style={{ marginTop: 16 }}>Argus is reading the shelf…</p>}

        {stage === 'review' && (
          <div style={{ marginTop: 16 }}>
            <p style={{ marginTop: 0 }}>
              Detected {items.length} {items.length === 1 ? 'item' : 'items'}. Edit anything that
              looks off, then add to inventory.
            </p>
            {notice && (
              <p
                role="status"
                style={{
                  margin: '0 0 12px',
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--pm-warn-soft, rgba(255,176,32,.12))',
                  color: 'var(--pm-ink-2)',
                  fontSize: 13,
                }}
              >
                {notice}
              </p>
            )}
            {combineNote && (
              <p
                role="status"
                style={{
                  margin: '0 0 12px',
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--pm-aqua-soft)',
                  color: 'var(--pm-ink-2)',
                  fontSize: 13,
                }}
              >
                {combineNote}
              </p>
            )}
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  <th style={{ textAlign: 'left', padding: 6 }}>Item</th>
                  <th style={{ textAlign: 'left', padding: 6 }}>Qty</th>
                  <th style={{ textAlign: 'left', padding: 6 }}>Unit</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.map((it, idx) => (
                  <tr key={idx}>
                    <td style={{ padding: 6 }}>
                      <input
                        value={it.name}
                        aria-label={`Item ${idx + 1} name`}
                        onChange={(e) => updateItem(idx, { name: e.target.value })}
                        style={{ width: '100%' }}
                      />
                      {(!!it.brand || !!it.suggestion || (it.codes?.length ?? 0) > 0) && (
                        <div
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            gap: 8,
                            marginTop: 4,
                            fontSize: 11,
                            color: 'var(--pm-ink-3)',
                          }}
                        >
                          {it.brand && <span>{it.brand}</span>}
                          {it.suggestion && (
                            <span title={`match score ${Math.round(it.suggestion.score * 100)}%`}>
                              {it.suggestion.via === 'code'
                                ? '✓ matched by code'
                                : it.suggestion.via === 'alias'
                                  ? '✓ matched from your review'
                                  : `≈ ${it.suggestion.name}`}
                            </span>
                          )}
                          {it.codes && it.codes.length > 0 && (
                            <span style={{ fontFamily: 'monospace' }}>{it.codes.join(', ')}</span>
                          )}
                        </div>
                      )}
                    </td>
                    <td style={{ padding: 6, width: 80, verticalAlign: 'top' }}>
                      <input
                        type="number"
                        min={0}
                        value={it.quantity ?? ''}
                        aria-label={`Item ${idx + 1} quantity`}
                        onChange={(e) =>
                          updateItem(idx, {
                            quantity: e.target.value === '' ? null : Number(e.target.value),
                          })
                        }
                        style={{
                          width: '100%',
                          // Draw the eye to counts the model wasn't sure about.
                          ...(it.count_confidence === 'low'
                            ? { borderColor: 'var(--pm-warn)', outline: '1px solid var(--pm-warn)' }
                            : null),
                        }}
                      />
                      {it.count_confidence === 'low' && (
                        <div
                          style={{
                            marginTop: 4,
                            fontSize: 11,
                            color: 'var(--pm-warn)',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 4,
                          }}
                        >
                          <span aria-hidden>⚠</span>
                          <span>Check count</span>
                        </div>
                      )}
                      {/* Two independent models agreed on this count (PM-334 §4):
                          the strongest evidence the pipeline produces — say so. */}
                      {it.count_source === 'detector_confirmed' &&
                        it.count_confidence !== 'low' && (
                          <div style={{ marginTop: 4 }}>
                            <span className="pm-pill is-pos" style={{ fontSize: 11 }}>
                              ✓ Count verified
                            </span>
                          </div>
                        )}
                    </td>
                    <td style={{ padding: 6, width: 100 }}>
                      <input
                        value={it.unit}
                        aria-label={`Item ${idx + 1} unit`}
                        onChange={(e) => updateItem(idx, { unit: e.target.value })}
                        style={{ width: '100%' }}
                      />
                    </td>
                    <td style={{ padding: 6 }}>
                      <button
                        type="button"
                        className="pm-ico-label"
                        onClick={() => removeItem(idx)}
                        aria-label={`Remove item ${idx + 1}`}
                      >
                        {I.x}
                        <span>Remove</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div
              style={{
                marginTop: 16,
                padding: 14,
                borderRadius: 10,
                background: 'var(--pm-surface)',
              }}
            >
              <LocationPicker
                value={locationId}
                onChange={setLocationId}
                label="Which location did you scan?"
                tone="dark"
              />
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
              <button
                type="button"
                className="pm-btn is-aqua"
                onClick={() => void commit()}
                disabled={items.length === 0 || locationId === null}
              >
                Add to inventory
              </button>
              <button type="button" className="pm-btn" onClick={() => setStage('choose')}>
                Try another photo
              </button>
            </div>
            {locationId === null && (
              <div style={{ fontSize: 12, color: 'var(--pm-ink-3)', marginTop: 8 }}>
                Pick the location you scanned to enable saving.
              </div>
            )}
          </div>
        )}

        {stage === 'saving' && <p style={{ marginTop: 16 }}>Saving items…</p>}

        {stage === 'done' && (
          <div style={{ marginTop: 16 }}>
            <p>
              Added {items.length} {items.length === 1 ? 'item' : 'items'} to your inventory.
            </p>
            {notice && <p role="status">{notice}</p>}
            <button type="button" className="pm-btn is-aqua" onClick={onClose}>
              Done
            </button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
