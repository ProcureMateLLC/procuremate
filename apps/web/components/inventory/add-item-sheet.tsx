'use client';

/**
 * Add inventory item sheet.
 *
 * Ported from `Inventory page design/Add Inventory Item.html` (DirectionSimple).
 * Three input modes — each wired to a real backend:
 *   - Photo   → POST /api/inventory/photo-parse    → confirm  → POST /api/chat/confirm (bulk insert)
 *   - Invoice → POST /api/invoices/extract-v2 (draft) → review → POST /api/chat/confirm
 *   - Mate    → POST /api/chat/parse               → confirm  → POST /api/chat/confirm (bulk insert)
 *
 * The old "Type it in" manual form merged into the Mate path (PM-294): describe
 * the items, then the shared confirm step covers quantities, and its per-row
 * Details expander covers the former form-only fields (brand/vendor/reorder/price).
 */

import { useEffect, useRef, useState, type ReactNode, useSyncExternalStore, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Tooltip } from '@/components/ui/tooltip';
import { track } from '@/lib/analytics/track';
import { type CategoryKey } from '@/components/inventory/category-icon';
import { LocationPicker } from '@/components/inventory/location-picker';
import { downscaleImageFile } from '@/lib/images/downscale';
import { usePhotoItemCapture } from '@/components/inventory/use-photo-item-capture';
import {
  type AddInventoryApi,
  type ParsedItem,
  createAuthedApi,
} from '@/components/inventory/add-inventory-api';
import { useMounted } from '@/components/shared/use-mounted';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { PurchaseReviewFlow } from '@/components/invoices/purchase-review-flow';
import { invoiceItemsFromDocument } from '@/components/inventory/add-inventory-api';
import type { InvoiceDocumentV2 } from '@procuremate/shared-types';

type Mode = 'photo' | 'invoice' | 'mate';

// Cap the multi-photo shelf upload so a large selection can't fan out into an
// unbounded run of paid vision calls (one per photo). Mirrors the batch cap in
// snap-shelf-modal.tsx.
const MAX_PHOTOS = 12;

// Shared shape threaded from AddItemSheet into every flow so they can branch on
// auth-vs-guest (room lock + which endpoints/nav) without re-deriving it.
interface FlowProps {
  onCancel: () => void;
  guestMode: boolean;
  lockedRoom?: { id: string; name: string };
  api: AddInventoryApi;
  /** Custom categories in use across the org, offered in the confirm-step picker. */
  categoryOptions: string[];
}

const CATEGORIES: { id: CategoryKey; label: string }[] = [
  { id: 'food', label: 'Food' },
  { id: 'hygiene', label: 'Hygiene' },
  { id: 'meds', label: 'Meds' },
  { id: 'cleaning', label: 'Cleaning' },
  { id: 'linens', label: 'Linens' },
  { id: 'other', label: 'Other' },
];

export function AddItemSheet({
  initialMode = 'photo',
  guestMode = false,
  lockedRoom,
  returnHref = '/inventory',
  onBack,
  api,
  categoryOptions = [],
  canReviewPurchases = false,
  initialPurchaseReview = false,
}: {
  initialMode?: Mode;
  guestMode?: boolean;
  lockedRoom?: { id: string; name: string };
  // Guest-mode only: walk back to the room's action menu. The authed sheet closes
  // to returnHref instead, so this is undefined there.
  onBack?: () => void;
  // Where close/onDone navigate back to. Defaults to /inventory (the list page);
  // callers that mount the sheet on another page (e.g. Receiving) pass their own
  // route so the overlay opens and closes in place instead of jumping away.
  returnHref?: string;
  // Submitter name (guest mode) is captured upstream and threaded into the api;
  // accepted here so the propless authed call site and the guest page share one
  // component signature.
  submitterName?: string;
  api?: AddInventoryApi;
  // Custom categories already in use across the org, offered for reuse in the
  // confirm-step category picker. Empty in guest mode (no org context).
  categoryOptions?: string[];
  canReviewPurchases?: boolean;
  initialPurchaseReview?: boolean;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>(initialMode);
  const [purchaseReview, setPurchaseReview] = useState(initialPurchaseReview && canReviewPurchases);
  const [receivedDocument, setReceivedDocument] = useState<InvoiceDocumentV2 | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Once a shelf photo is picked we hide the mode tiles so the photo can fill the
  // freed height as the hero (PhotoFlow reports this up). "Remove" brings them back.
  const [photoFocus, setPhotoFocus] = useState(false);
  // Default to the authenticated endpoints + returnHref nav; the guest page
  // injects its own api (createGuestApi) instead.
  const resolvedApi = api ?? createAuthedApi(router, returnHref);

  // replace (not push) so closing doesn't leave ?add=1 in history. The guest
  // upload is a full-screen page with nothing to close to, so it's a no-op there.
  const close = () => {
    if (guestMode) return;
    router.replace(returnHref);
  };

  // Guest mode has no modal to close — the way out is Back, which walks history to
  // the room's action menu, the same as the other guest steps. This is what the
  // footer Cancel and the named back control both do here (in the authed sheet
  // Cancel closes to returnHref instead).
  const goBack = () => onBack?.();
  const onFlowCancel = guestMode ? goBack : close;

  // URL-mounted dialogs have no Radix Trigger. Preserve the actual invoking control.
  useEffect(() => {
    if (guestMode) return;
    returnFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      if (returnFocus.current?.isConnected) returnFocus.current.focus();
    };
  }, [guestMode]);

  // The sheet is portalled to <body>, so it must not render until the client has
  // mounted — the server tree has no portal target. A flag (rather than a bare
  // `typeof document` check) keeps the server and first client render identical.
  const mounted = useMounted();

  const flowProps: Omit<FlowProps, 'onCancel'> = {
    guestMode,
    lockedRoom,
    api: resolvedApi,
    categoryOptions,
  };

  if (!mounted) return null;

  /* Portalled to <body> rather than rendered in place. `main` is
     `position: relative; z-index: 1` (it needs a stacking context so the hero
     glow in `main::before` can sit at z-index:-1), which traps every overlay
     rendered inside it at that one layer. Below 900px the sidebar becomes a
     fixed drawer at z-index:70, so an in-place sheet — at any z-index — was
     painted UNDER the open nav, clipping the dialog's left edge. Escaping to
     body puts it back on the real overlay layer, the same reason the fullscreen
     lightbox below is portalled. */
  const content = (
    <div className="ai-sheet">
      {/* Named back control, matching the other guest steps ("‹ Break Room") — the
            authed sheet uses the close (✕) button instead. */}
      {guestMode && (
        <button
          type="button"
          className="pm-room-qr-back"
          onClick={goBack}
          style={{ marginBottom: 4 }}
        >
          <span aria-hidden>‹</span> {lockedRoom?.name ?? 'Back'}
        </button>
      )}
      <div className="ai-sheet-head">
        <div>
          {guestMode ? (
            <div className="ai-sheet-title">Add an item</div>
          ) : (
            <DialogTitle ref={heading} tabIndex={-1} className="ai-sheet-title">
              {purchaseReview ? 'Review purchase' : 'Add inventory item'}
            </DialogTitle>
          )}
          <div className="ai-sheet-sub">
            Pick how you want to add it. You can always edit later.
          </div>
        </div>
        {!guestMode && (
          <Tooltip label="Close">
            <button type="button" className="ai-sheet-close" onClick={close} aria-label="Close">
              <Icon name="close" />
            </button>
          </Tooltip>
        )}
      </div>

      {!purchaseReview && !(mode === 'photo' && photoFocus) && (
        <div className="ai-modes">
          <ModeTile
            id="photo"
            mode={mode}
            onSelect={setMode}
            icon="camera"
            label="Take a pic"
            sub="Camera does the counting"
            recommended
          />
          <ModeTile
            id="mate"
            mode={mode}
            onSelect={setMode}
            icon="sparkle"
            label="Describe it"
            sub="Type or dictate — Argus fills in the details"
          />
          <ModeTile
            id="invoice"
            mode={mode}
            onSelect={setMode}
            icon="invoice"
            label="Scan invoice or receipt"
            sub="Upload or snap a photo"
          />
        </div>
      )}

      {mode === 'invoice' && canReviewPurchases && !guestMode && (
        <div className="purchase-review-actions">
          <button
            type="button"
            className={`pm-btn ${purchaseReview ? 'is-primary' : ''}`}
            aria-pressed={purchaseReview}
            onClick={() => setPurchaseReview(true)}
          >
            Review purchase
          </button>
          <button
            type="button"
            className={`pm-btn ${!purchaseReview ? 'is-primary' : ''}`}
            aria-pressed={!purchaseReview}
            onClick={() => setPurchaseReview(false)}
          >
            Receive items
          </button>
        </div>
      )}
      {purchaseReview && (
        <PurchaseReviewFlow
          onCancel={onFlowCancel}
          onReceive={(doc) => {
            setReceivedDocument(doc);
            setPurchaseReview(false);
          }}
        />
      )}
      {!purchaseReview && mode === 'photo' && (
        <PhotoFlow onCancel={onFlowCancel} onFocusChange={setPhotoFocus} {...flowProps} />
      )}
      {!purchaseReview && mode === 'invoice' && (
        <InvoiceFlow onCancel={onFlowCancel} {...flowProps} initialDocument={receivedDocument} />
      )}
      {!purchaseReview && mode === 'mate' && <MateFlow onCancel={onFlowCancel} {...flowProps} />}
    </div>
  );
  if (guestMode)
    return createPortal(
      <div
        className="ai-sheet-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="Add inventory item"
      >
        {content}
      </div>,
      document.body,
    );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        hideClose
        className={`purchase-review-dialog ${purchaseReview ? 'is-reviewing' : ''}`}
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          heading.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocus.current?.focus();
        }}
      >
        {content}
      </DialogContent>
    </Dialog>
  );
}

function ModeTile({
  id,
  mode,
  onSelect,
  icon,
  label,
  sub,
  recommended,
}: {
  id: Mode;
  mode: Mode;
  onSelect: (m: Mode) => void;
  icon: IconName;
  label: string;
  sub: string;
  recommended?: boolean;
}) {
  const on = mode === id;
  const cls = ['ai-mode', on && 'is-on', recommended && 'is-rec'].filter(Boolean).join(' ');
  return (
    <button type="button" className={cls} onClick={() => onSelect(id)}>
      {recommended && <span className="ai-mode-rec">Recommended</span>}
      <div className="ai-mode-icon">
        <Icon name={icon} />
      </div>
      <div>
        <div className="ai-mode-label">{label}</div>
        <div className="ai-mode-sub">{sub}</div>
      </div>
    </button>
  );
}

// ── Photo flow ──────────────────────────────────────────────────
function PhotoFlow({
  onCancel,
  guestMode,
  lockedRoom,
  api,
  categoryOptions,
  onFocusChange,
}: FlowProps & {
  /** Reported true while a photo is staged so the sheet hides its mode tiles. */
  onFocusChange: (active: boolean) => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const fileRef = useRef<HTMLInputElement>(null);
  // Multiple shelf photos can be staged at once — each is read separately and the
  // detected rows are pooled into one confirm list (the user reviews before save).
  // Parsing, downscaling, and the confirm call live in the shared capture
  // engine (also driven by the onboarding item-capture step) — see
  // use-photo-item-capture.ts.
  const [files, setFiles] = useState<File[]>([]);
  const capture = usePhotoItemCapture(api);
  const { parsed, busy, error } = capture;
  const [locationId, setLocationId] = useState<string | null>(lockedRoom?.id ?? null);
  const primary = files[0] ?? null;

  // Show a thumbnail of the first chosen shelf photo so the user can confirm
  // they picked the right image before Argus reads it. Derived, not synced
  // through an effect (react-hooks/set-state-in-effect); the revoke effect
  // below releases every committed URL on change/unmount. A render React
  // discards before committing can strand one small blob URL until unload —
  // acceptable for a preview, and the common path leaks nothing.
  const previewUrl = useMemo(() => (primary ? URL.createObjectURL(primary) : null), [primary]);
  useEffect(() => {
    if (!previewUrl) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  // Hide the mode tiles while a photo is staged (and restore them on unmount).
  useEffect(() => {
    onFocusChange(!!(primary && previewUrl));
  }, [primary, previewUrl, onFocusChange]);
  useEffect(() => () => onFocusChange(false), [onFocusChange]);

  // Fullscreen lightbox for the staged photo. Esc closes the lightbox first
  // (capture + stopImmediatePropagation) so it doesn't also close the sheet.
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        setExpanded(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [expanded]);

  async function parse() {
    // Undecodable files fall through unchanged (best-effort) and the server
    // still validates size; the engine isolates each photo's failure so one
    // bad shot can't discard the rows already read from the others.
    const outcome = await capture.parsePhotos(files);
    // Some photos read, some didn't — keep what was found and say so, rather
    // than throwing away good detections because one request failed.
    if (outcome && outcome.failed > 0) {
      toast.error(
        `Couldn't read ${outcome.failed} of ${files.length} photo${files.length === 1 ? '' : 's'} — added what Argus found in the rest.`,
      );
    }
  }

  async function commit() {
    try {
      const count = await capture.commit(locationId);
      track('inventory_item_added', { quantity: count, source: 'photo' });
      toast.success(`Added ${count} item${count === 1 ? '' : 's'} from photo`);
      api.onDone();
    } catch {
      // The engine already set capture.error, rendered below.
    }
  }

  if (parsed) {
    return (
      <ConfirmList
        items={parsed}
        onChange={capture.setParsed}
        categoryOptions={categoryOptions}
        locationId={locationId}
        onLocationChange={setLocationId}
        lockedRoom={lockedRoom}
        guestMode={guestMode}
        onCancel={() => {
          // Guard the discard — clicking this throws away everything Argus just
          // found, so confirm before wiping the parsed list and the photos.
          void (async () => {
            const ok = await confirm({
              title: 'Use different photos?',
              description: `This clears the ${parsed.length} item${
                parsed.length === 1 ? '' : 's'
              } Argus found so you can upload new ones.`,
              confirmLabel: 'Use different photos',
            });
            if (!ok) return;
            capture.setParsed(null);
            setFiles([]);
          })();
        }}
        onSubmit={commit}
        busy={busy}
        error={error}
        cancelLabel="Use different photos"
        submitLabel={
          busy ? 'Saving…' : `Add ${parsed.length} item${parsed.length === 1 ? '' : 's'}`
        }
      />
    );
  }

  const count = files.length;
  const totalKb = files.reduce((n, f) => n + f.size, 0) / 1024;

  return (
    <>
      <div className={`ai-sheet-body ${primary && previewUrl ? 'is-photo' : ''}`}>
        <div
          className={primary && previewUrl ? 'ai-photo-fill' : undefined}
          style={
            primary && previewUrl
              ? undefined
              : { display: 'flex', flexDirection: 'column', gap: 14 }
          }
        >
          {/* Two states in one box: an empty-state prompt before a photo is
              picked, and a hero preview once one is. With the mode tiles hidden
              (the sheet collapses them), the photo fills the freed height and
              fits any aspect via object-fit, so a tall portrait never scrolls.
              With several photos staged, the first is the hero and a "+N" badge
              marks the rest. */}
          <div className={`ai-drop ${primary && previewUrl ? 'has-photo' : ''}`}>
            {primary && previewUrl ? (
              <>
                <div className="ai-photo-frame">
                  <div className="ai-photo-shell">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={previewUrl}
                      alt="Selected shelf photo preview"
                      className="ai-photo-preview"
                    />
                    {count > 1 && (
                      <span className="ai-photo-count" aria-hidden="true">
                        +{count - 1}
                      </span>
                    )}
                    <button
                      type="button"
                      className="ai-photo-expand"
                      aria-label="View photo fullscreen"
                      onClick={() => setExpanded(true)}
                    >
                      <Icon name="maximize" width={16} height={16} />
                    </button>
                  </div>
                </div>
                <div className="ai-photo-bar">
                  <span className="ai-photo-name">
                    {count === 1
                      ? `${primary.name} · ${(primary.size / 1024).toFixed(0)} KB`
                      : `${count} photos · ${totalKb.toFixed(0)} KB`}
                  </span>
                  <button
                    type="button"
                    className="pm-btn is-sm ai-photo-change"
                    onClick={() => fileRef.current?.click()}
                  >
                    <Icon name="upload" width={15} height={15} />
                    Change photos
                  </button>
                  <button
                    type="button"
                    className="ai-photo-remove"
                    onClick={() => {
                      setFiles([]);
                      capture.setError(null);
                    }}
                  >
                    Remove
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="ai-drop-icon">
                  <Icon name="camera" width={26} height={26} />
                </div>
                <div>
                  <div className="ai-drop-title">Snap a photo of the shelf</div>
                  <div className="ai-drop-sub">
                    Argus counts what&apos;s there. You just confirm and save. Add several at once.
                  </div>
                </div>
                <button
                  type="button"
                  className="pm-btn is-primary is-lg"
                  onClick={() => fileRef.current?.click()}
                >
                  <Icon name="upload" width={16} height={16} />
                  Upload photos
                </button>
              </>
            )}
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => {
                const picked = e.target.files ? Array.from(e.target.files) : [];
                // Reset the value so re-selecting the same photo(s) re-fires
                // onChange. Re-picking an identical file is otherwise suppressed —
                // the common mobile trigger is iOS naming every camera shot
                // "image.jpg", so without this a retake reads as "no change" and is
                // silently dropped.
                e.target.value = '';
                if (picked.length === 0) return; // cancelled picker keeps current photos
                if (picked.length > MAX_PHOTOS) {
                  toast.error(`That's a lot — reading the first ${MAX_PHOTOS} photos.`);
                }
                setFiles(picked.slice(0, MAX_PHOTOS));
                capture.setError(null);
              }}
            />
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: primary && previewUrl ? 'center' : 'flex-start',
              gap: 10,
              fontSize: 12.5,
              color: 'var(--pm-ink-2)',
            }}
          >
            <MateAvatar size={18} />
            Works best with the shelf lit and the camera straight on.
          </div>
          {error && <div className="ai-error">{error}</div>}
        </div>
      </div>

      <Footer
        ready={count > 0}
        readyLabel={
          count === 0
            ? 'Pick a photo to begin'
            : count === 1
              ? `Ready · ${primary?.name ?? '1 photo'}`
              : `Ready · ${count} photos`
        }
        submitLabel={busy ? 'Reading…' : count > 1 ? `Read ${count} photos` : 'Read photo'}
        onSubmit={parse}
        onCancel={onCancel}
        disabled={busy || count === 0}
      />

      {/* Fullscreen lightbox — portalled to body so the sheet's overflow/blur
          ancestor can't clip or mis-anchor it. Click anywhere or ✕ to close. */}
      {expanded &&
        previewUrl &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="ai-lightbox"
            role="dialog"
            aria-label="Photo preview"
            onClick={() => setExpanded(false)}
          >
            <button
              type="button"
              className="ai-lightbox-close"
              aria-label="Close fullscreen"
              onClick={() => setExpanded(false)}
            >
              <Icon name="close" />
            </button>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={previewUrl} alt="Shelf photo, full size" />
          </div>,
          document.body,
        )}
    </>
  );
}

// ── Invoice flow ────────────────────────────────────────────────
function InvoiceFlow({
  onCancel,
  guestMode,
  lockedRoom,
  api,
  categoryOptions,
  initialDocument,
}: FlowProps & { initialDocument?: InvoiceDocumentV2 | null }) {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  // Both modes finish the invoice in-sheet: extract → manual receiving review → stock.
  // The authed path used to hand the draft to /invoices/new; that page is gone.
  const [parsed, setParsed] = useState<ParsedItem[] | null>(() =>
    initialDocument ? invoiceItemsFromDocument(initialDocument) : null,
  );
  const [locationId, setLocationId] = useState<string | null>(lockedRoom?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function upload() {
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    try {
      // Same body-cap downscale as the shelf photo, but keep more resolution so
      // small invoice/receipt line-item text stays legible for OCR. A PDF isn't
      // an image/* type, so downscaleImageFile returns it untouched.
      const upload = await downscaleImageFile(file, 2200);
      const items = await api.invoiceExtract(upload);
      if (items.length === 0) {
        setError("Argus couldn't find any line items on that. Try a clearer photo or PDF.");
        return;
      }
      setParsed(items);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!parsed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.confirmItems(parsed, locationId);
      track('inventory_item_added', { quantity: parsed.length, source: 'invoice' });
      toast.success(`Added ${parsed.length} item${parsed.length === 1 ? '' : 's'} from invoice`);
      api.onDone();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Something went wrong saving those items — check your connection and try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  if (parsed) {
    return (
      <ConfirmList
        items={parsed}
        onChange={setParsed}
        categoryOptions={categoryOptions}
        locationId={locationId}
        onLocationChange={setLocationId}
        lockedRoom={lockedRoom}
        guestMode={guestMode}
        onCancel={() => {
          setParsed(null);
          setFile(null);
        }}
        onSubmit={commit}
        busy={busy}
        error={error}
        cancelLabel="Use a different file"
        submitLabel={
          busy ? 'Saving…' : `Add ${parsed.length} item${parsed.length === 1 ? '' : 's'}`
        }
      />
    );
  }

  return (
    <>
      <div className="ai-sheet-body">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="ai-drop dashed">
            <div className="ai-drop-icon">
              <Icon name="invoice" width={26} height={26} />
            </div>
            <div>
              <div className="ai-drop-title">Drop your invoice or receipt here</div>
              <div className="ai-drop-sub">
                PDF or photo (invoice or store receipt). Review the items before adding stock.
              </div>
            </div>
            <div
              style={{
                display: 'inline-flex',
                gap: 10,
                marginTop: 16,
                flexWrap: 'wrap',
                justifyContent: 'center',
              }}
            >
              <button
                type="button"
                className="pm-btn is-primary is-lg"
                onClick={() => fileRef.current?.click()}
              >
                <Icon name="upload" width={16} height={16} />
                {file ? 'Change file' : 'Choose a file'}
              </button>
              <input
                ref={fileRef}
                type="file"
                accept="application/pdf,image/png,image/jpeg,image/heic,image/webp"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const picked = e.target.files?.[0] ?? null;
                  // Reset the value so re-selecting the same file re-fires onChange.
                  // Re-picking an identical file (same-named PDF/photo, or an iOS
                  // camera capture — always "image.jpg") is otherwise suppressed and
                  // the pick is silently dropped.
                  e.target.value = '';
                  if (!picked) return; // cancelled picker keeps the current file
                  setFile(picked);
                  setError(null);
                }}
              />
            </div>
            {file && (
              <div style={{ fontSize: 12, color: 'var(--pm-ink-2)', marginTop: 8 }}>
                {file.name} · {(file.size / 1024).toFixed(0)} KB
              </div>
            )}
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              fontSize: 12.5,
              color: 'var(--pm-ink-2)',
            }}
          >
            <span className="pm-pill is-aqua">
              <Icon name="sparkle" width={13} height={13} /> Argus reads it
            </span>
            Handwritten receipts work too.
          </div>
          {error && <div className="ai-error">{error}</div>}
        </div>
      </div>

      <Footer
        ready={!!file}
        readyLabel={file ? `Ready · ${file.name}` : 'Pick a file to begin'}
        submitLabel={busy ? 'Reading…' : 'Upload & extract'}
        onSubmit={upload}
        onCancel={onCancel}
        disabled={busy || !file}
      />
    </>
  );
}

// ── Speech-to-text (Web Speech API) ─────────────────────────────
// Minimal structural types for the browser SpeechRecognition API — it isn't in
// the TS lib DOM defs and is vendor-prefixed in some browsers.
interface SpeechRecognitionResultLike {
  0: { transcript: string };
}
interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start: () => void;
  stop: () => void;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error?: string }) => void) | null;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const speechSupportSubscribe = () => () => {
  /* the snapshot never changes; nothing to unsubscribe */
};

/** Dictation helper: appends recognized speech to a text field. */
function useSpeechToText(onTranscript: (text: string) => void) {
  // Support is a fact about the browser: server snapshot no, client snapshot
  // answers for real after hydration — no mount effect needed.
  const supported = useSyncExternalStore(
    speechSupportSubscribe,
    () => getSpeechRecognitionCtor() !== null,
    () => false,
  );
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recRef = useRef<SpeechRecognitionLike | null>(null);

  useEffect(() => () => recRef.current?.stop(), []);

  const toggle = () => {
    setError(null);
    if (listening) {
      recRef.current?.stop();
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = 'en-US';
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = (e) => {
      const text = Array.from(e.results)
        .map((r) => r[0].transcript)
        .join(' ')
        .trim();
      if (text) onTranscript(text);
    };
    rec.onend = () => setListening(false);
    rec.onerror = (e) => {
      setListening(false);
      // "no-speech" just means the user said nothing before the timeout — not an error.
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      setError(
        e.error === 'not-allowed' || e.error === 'service-not-allowed'
          ? 'Microphone access is blocked — allow it for this site in your browser and try again.'
          : "Voice capture didn't work — try again or just type it.",
      );
    };
    recRef.current = rec;
    setListening(true);
    rec.start();
  };

  return { supported, listening, error, toggle };
}

// ── Mate (chat) flow ────────────────────────────────────────────
function MateFlow({ onCancel, guestMode, lockedRoom, api, categoryOptions }: FlowProps) {
  const toast = useToast();
  const [message, setMessage] = useState('');
  const [parsed, setParsed] = useState<ParsedItem[] | null>(null);
  const [locationId, setLocationId] = useState<string | null>(lockedRoom?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const speech = useSpeechToText((text) =>
    setMessage((m) => (m.trim() ? `${m.trim()} ${text}` : text)),
  );

  async function parse() {
    if (!message.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const items = await api.describeParse(message.trim());
      if (items.length === 0) {
        setError("Argus didn't find any items. Try being more specific (e.g. '4 cases of water').");
        return;
      }
      setParsed(items);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Something went wrong — check your connection and try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!parsed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.confirmItems(parsed, locationId);
      track('inventory_item_added', { quantity: parsed.length, source: 'mate' });
      toast.success(`Added ${parsed.length} item${parsed.length === 1 ? '' : 's'}`);
      api.onDone();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Something went wrong saving those items — check your connection and try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  if (parsed) {
    return (
      <ConfirmList
        items={parsed}
        onChange={setParsed}
        categoryOptions={categoryOptions}
        locationId={locationId}
        onLocationChange={setLocationId}
        lockedRoom={lockedRoom}
        guestMode={guestMode}
        checkDuplicates
        onCancel={() => setParsed(null)}
        onSubmit={commit}
        busy={busy}
        error={error}
        cancelLabel="Edit message"
        submitLabel={
          busy ? 'Saving…' : `Add ${parsed.length} item${parsed.length === 1 ? '' : 's'}`
        }
      />
    );
  }

  return (
    <>
      <div className="ai-sheet-body">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="ai-mate-pill">
            <MateAvatar />
            <div style={{ flex: 1 }}>
              <div
                style={{
                  fontSize: 15,
                  fontWeight: 600,
                  color: 'var(--pm-ink)',
                  marginBottom: 4,
                }}
              >
                Just tell me, in plain English.
              </div>
              <div style={{ fontSize: 13, color: 'var(--pm-ink-2)' }}>
                <i>&ldquo;Got 4 cases of water from Costco&rdquo;</i> ·{' '}
                <i>&ldquo;12 boxes of masks for the closet&rdquo;</i>
              </div>
            </div>
          </div>
          <div style={{ position: 'relative' }}>
            <textarea
              className="ai-textarea"
              placeholder={speech.listening ? 'Listening… speak now' : 'What did you get?'}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              maxLength={2500}
              autoFocus
            />
            {speech.supported && (
              <button
                type="button"
                onClick={speech.toggle}
                aria-label={speech.listening ? 'Stop dictation' : 'Dictate with your voice'}
                aria-pressed={speech.listening}
                title={speech.listening ? 'Stop dictation' : 'Dictate with your voice'}
                className={speech.listening ? 'ai-mic is-live' : 'ai-mic'}
              >
                <Icon name="mic" width={15} height={15} />
                {speech.listening ? 'Listening…' : 'Speak'}
              </button>
            )}
          </div>
          <div style={{ fontSize: 11, color: 'var(--pm-ink-2)', textAlign: 'right' }}>
            {message.length}/2500
          </div>
          {speech.error && <div className="ai-error">{speech.error}</div>}
          {error && <div className="ai-error">{error}</div>}
        </div>
      </div>

      <Footer
        ready={message.trim().length > 0}
        readyLabel={message.trim() ? 'Ready' : 'Describe what you got'}
        submitLabel={busy ? 'Adding…' : 'Add to inventory'}
        onSubmit={parse}
        onCancel={onCancel}
        disabled={busy || !message.trim()}
      />
    </>
  );
}

// ── Confirm list (shared by Photo + Invoice(guest) + Mate) ──────
function ConfirmList({
  items,
  onChange,
  locationId,
  onLocationChange,
  lockedRoom,
  guestMode,
  categoryOptions = [],
  checkDuplicates,
  onCancel,
  onSubmit,
  busy,
  error,
  cancelLabel,
  submitLabel,
}: {
  items: ParsedItem[];
  onChange: (next: ParsedItem[]) => void;
  locationId: string | null;
  onLocationChange: (id: string) => void;
  lockedRoom?: { id: string; name: string };
  /** Custom categories in use across the org, offered for reuse in the picker. */
  categoryOptions?: string[];
  /** Guests never set pricing/vendor details, so the Details expander is authed-only. */
  guestMode?: boolean;
  /** Fuzzy-duplicate merge prompts (PM-282). On for the describe path only —
   *  photo/invoice rows routinely re-list stock you already track, so prompting
   *  there would be pure noise (merge-on-add reconciles those server-side). */
  checkDuplicates?: boolean;
  onCancel: () => void;
  onSubmit: () => void | Promise<void>;
  busy: boolean;
  error: string | null;
  cancelLabel: string;
  submitLabel: string;
}) {
  // One row's optional-details panel open at a time keeps the list scannable.
  const [detailsFor, setDetailsFor] = useState<number | null>(null);

  // Org-wide custom categories for the picker datalist — canonical ones already
  // come from CATEGORIES, so drop any that collide (case-insensitive) and dedupe.
  const orgCustomCategories = (() => {
    const canonical = new Set<string>(CATEGORIES.map((c) => c.id));
    const seen = new Set<string>();
    const out: string[] = [];
    for (const c of categoryOptions) {
      const t = c?.trim();
      if (!t) continue;
      const key = t.toLowerCase();
      if (canonical.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push(t);
    }
    return out.sort((a, b) => a.localeCompare(b));
  })();

  const toast = useToast();
  // PM-282 merge prompts, keyed by normalized row name. `null` = lookup pending
  // or failed (show nothing); [] = checked, no candidates. Dismissals stick to
  // the name so re-renders and row reordering don't resurrect the prompt.
  const [dupes, setDupes] = useState<Record<string, DupCandidate[]>>({});
  const [dupDismissed, setDupDismissed] = useState<Record<string, true>>({});
  const [mergingRow, setMergingRow] = useState<number | null>(null);
  const dupKey = (name: string) => name.trim().toLowerCase();

  // Debounced fuzzy-duplicate lookup for names we harbor't checked yet.
  // Best-effort: any failure just yields no prompt — a lookup hiccup must never
  // block adding items.
  useEffect(() => {
    if (!checkDuplicates || guestMode) return;
    const pending = [...new Set(items.map((i) => dupKey(i.name)).filter((n) => n.length >= 2))]
      .filter((n) => !(n in dupes))
      .slice(0, 10);
    if (pending.length === 0) return;
    let cancelled = false;
    const t = setTimeout(() => {
      void (async () => {
        const entries = await Promise.all(
          pending.map(async (name) => {
            try {
              const res = await fetch(
                `/api/inventory/duplicate-check?name=${encodeURIComponent(name)}`,
              );
              const body = (await res.json()) as {
                ok?: boolean;
                data?: { candidates?: DupCandidate[] };
              };
              return [name, body?.ok ? (body.data?.candidates ?? []) : []] as const;
            } catch {
              return [name, [] as DupCandidate[]] as const;
            }
          }),
        );
        if (!cancelled) setDupes((d) => ({ ...d, ...Object.fromEntries(entries) }));
      })();
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [items, checkDuplicates, guestMode, dupes]);

  // "Merge" — add the row's quantity onto the existing item instead of creating
  // a near-duplicate, then drop the row from the confirm list. Goes straight to
  // that item's adjust endpoint (delta add), so it merges into the real row
  // regardless of how the typed name would canonicalize.
  async function mergeRowInto(rowIndex: number, candidate: DupCandidate) {
    const row = items[rowIndex];
    const qty = row?.quantity ?? 0;
    if (mergingRow !== null || !row || qty <= 0) return;
    setMergingRow(rowIndex);
    try {
      const res = await fetch(`/api/inventory/${candidate.itemId}/adjust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delta: qty, source: 'manual' }),
      });
      const body = (await res.json()) as { ok?: boolean; error?: { message?: string } };
      if (!res.ok || !body?.ok)
        throw new Error(body?.error?.message ?? 'Could not merge into that item.');
      track('inventory_item_added', { quantity: qty, source: 'confirm_merge' });
      toast.success(`Added ${qty} ${row.unit} to “${candidate.displayName}”`);
      onChange(items.filter((_, idx) => idx !== rowIndex));
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Something went wrong merging into that item.',
      );
    } finally {
      setMergingRow(null);
    }
  }
  // Remember the most recently removed row so an accidental delete can be undone.
  // `afterItems` pins the stash to the exact array the removal produced; any
  // later edit or re-parse swaps the array identity and invalidates the undo,
  // so we never resurrect a row into a list it didn't come from.
  const [lastRemoved, setLastRemoved] = useState<{
    item: ParsedItem;
    index: number;
    afterItems: ParsedItem[];
  } | null>(null);
  const canUndo = lastRemoved !== null && lastRemoved.afterItems === items;

  const update = (i: number, patch: Partial<ParsedItem>) => {
    onChange(items.map((it, idx) => (idx === i ? { ...it, ...patch } : it)));
  };
  const remove = (i: number) => {
    const removed = items[i];
    const next = items.filter((_, idx) => idx !== i);
    if (removed) setLastRemoved({ item: removed, index: i, afterItems: next });
    onChange(next);
  };
  const undoRemove = () => {
    if (lastRemoved?.afterItems !== items) {
      setLastRemoved(null);
      return;
    }
    const next = [...items];
    next.splice(Math.min(lastRemoved.index, next.length), 0, lastRemoved.item);
    onChange(next);
    setLastRemoved(null);
  };

  // Every row must be complete — a half-filled row is asked about (highlighted),
  // never silently dropped or defaulted (PM-294). The parse step returns
  // quantity: null when the user didn't state one, so this is the targeted
  // follow-up: fill in the red boxes, then save.
  const rowComplete = (i: ParsedItem) =>
    Boolean(i.name.trim()) &&
    (i.quantity ?? 0) > 0 &&
    (!i.requiresUnit || (Boolean(i.unit.trim()) && Number.isSafeInteger(i.quantity)));
  const incomplete = items.filter((i) => !rowComplete(i)).length;
  const ready = items.length > 0 && incomplete === 0 && locationId !== null;
  const invoiceIssues = [...new Set(items.flatMap((i) => i.invoiceReview ?? []))];

  return (
    <>
      <div className="ai-sheet-body">
        {items.some((i) => i.requiresUnit) && (
          <div className="ai-unit-note" role="status">
            Check the items and counting units against what you received. Saving adds stock; it does
            not record payment or a verified purchase.
            {invoiceIssues.length > 0 && (
              <ul>
                {invoiceIssues.map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
          <MateAvatar size={22} />
          <div style={{ fontSize: 14, color: 'var(--pm-ink)', fontWeight: 600 }}>
            Argus found {items.length} item{items.length === 1 ? '' : 's'}. Tweak any row before
            saving.
          </div>
        </div>
        <div style={{ marginBottom: 14 }}>
          {lockedRoom ? (
            <div className="pm-pill is-aqua">Adding to: {lockedRoom.name}</div>
          ) : (
            <LocationPicker
              value={locationId}
              onChange={onLocationChange}
              label="Which location are these going to?"
            />
          )}
        </div>
        {/* One shared category datalist for every row's category input (a per-row
            copy would emit duplicate DOM ids). Canonical categories + existing org
            custom categories, offered for reuse. */}
        <datalist id="pm-add-category-options">
          {CATEGORIES.map((c) => (
            <option key={c.id} value={c.label} />
          ))}
          {orgCustomCategories.map((c) => (
            <option key={`x:${c.toLowerCase()}`} value={c} />
          ))}
        </datalist>
        <div>
          {items.map((it, i) => (
            <div key={i}>
              <div className="ai-confirm-row">
                <input
                  className="ai-confirm-input"
                  value={it.name}
                  onChange={(e) => update(i, { name: e.target.value })}
                  placeholder="Item name"
                  aria-invalid={!it.name.trim()}
                  style={!it.name.trim() ? { borderColor: 'var(--pm-err)' } : undefined}
                />
                <input
                  className="ai-confirm-input"
                  inputMode="numeric"
                  value={it.quantity ?? ''}
                  onChange={(e) => {
                    const v = e.target.value.replace(/[^0-9]/g, '');
                    update(i, { quantity: v === '' ? null : Number(v) });
                  }}
                  placeholder="how many?"
                  aria-label="Quantity"
                  aria-invalid={!((it.quantity ?? 0) > 0)}
                  style={!((it.quantity ?? 0) > 0) ? { borderColor: 'var(--pm-err)' } : undefined}
                />
                <input
                  className="ai-confirm-input"
                  value={it.unit}
                  onChange={(e) =>
                    update(i, {
                      unit: e.target.value,
                      ...(it.requiresUnit ? { unitCost: null } : {}),
                    })
                  }
                  placeholder="unit"
                  aria-label="Counting unit"
                  aria-invalid={it.requiresUnit && !it.unit.trim()}
                  style={
                    it.requiresUnit && !it.unit.trim()
                      ? { borderColor: 'var(--pm-err)' }
                      : undefined
                  }
                />
                <button
                  type="button"
                  className="ai-confirm-del"
                  onClick={() => remove(i)}
                  aria-label="Remove"
                >
                  <Icon name="trash" />
                </button>
              </div>
              {(() => {
                const key = dupKey(it.name);
                const candidates = dupes[key];
                if (!candidates || candidates.length === 0 || dupDismissed[key]) return null;
                return (
                  <div className="ai-dupe-prompt" role="status">
                    <div className="ai-dupe-lead">
                      You may already track this. <strong>Merge</strong> to add your count onto the
                      existing item.
                    </div>
                    <div className="ai-dupe-list">
                      {candidates.map((c) => (
                        <div key={c.itemId} className="ai-dupe-cand">
                          <span className="ai-dupe-name">
                            <strong>{c.displayName}</strong>
                            {c.roomName ? (
                              <span className="ai-dupe-room"> · {c.roomName}</span>
                            ) : null}
                          </span>
                          <button
                            type="button"
                            className="pm-btn is-sm"
                            style={{ flexShrink: 0 }}
                            disabled={mergingRow !== null || (it.quantity ?? 0) <= 0}
                            onClick={() => void mergeRowInto(i, c)}
                          >
                            {mergingRow === i ? 'Merging…' : 'Merge'}
                          </button>
                        </div>
                      ))}
                    </div>
                    <button
                      type="button"
                      className="ai-dupe-dismiss"
                      onClick={() => setDupDismissed((d) => ({ ...d, [key]: true }))}
                    >
                      No, add as a new item
                    </button>
                  </div>
                );
              })()}
              {!guestMode && (
                <div style={{ margin: '2px 0 10px' }}>
                  <button
                    type="button"
                    onClick={() => setDetailsFor((d) => (d === i ? null : i))}
                    aria-expanded={detailsFor === i}
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color: 'var(--pm-ink-3)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                    }}
                  >
                    Details
                    <span
                      style={{
                        display: 'grid',
                        placeItems: 'center',
                        transform: detailsFor === i ? 'rotate(180deg)' : 'none',
                        transition: 'transform var(--pm-dur-fast)',
                      }}
                    >
                      <Icon name="chevDn" width={13} height={13} />
                    </span>
                    <span style={{ fontWeight: 500 }}>{detailsSummary(it)}</span>
                  </button>
                  {detailsFor === i && (
                    <div className="ai-mate-grid" style={{ marginTop: 8 }}>
                      <label>
                        <span className="ai-mate-label">Category</span>
                        {/* Free-type OR pick a canonical/existing custom category
                            (shared datalist below). Custom ones are no longer forced
                            to "Other", and a category coined elsewhere is offered for
                            reuse. The raw text is kept as-typed (so multi-word names
                            like "Paper Goods" survive); it's normalized to the stored
                            form once on submit (see add-inventory-api confirmItems). */}
                        <input
                          className="ai-mate-input"
                          list="pm-add-category-options"
                          value={it.category ?? ''}
                          onChange={(e) => update(i, { category: e.target.value || undefined })}
                          placeholder="e.g. Drinks"
                          maxLength={100}
                        />
                      </label>
                      <label>
                        <span className="ai-mate-label">Brand</span>
                        <input
                          className="ai-mate-input"
                          value={it.brand ?? ''}
                          onChange={(e) => update(i, { brand: e.target.value || null })}
                          placeholder="e.g. Kirkland"
                        />
                      </label>
                      <label>
                        <span className="ai-mate-label">Reorder when below</span>
                        <input
                          className="ai-mate-input"
                          inputMode="numeric"
                          value={it.reorder ?? ''}
                          onChange={(e) => {
                            const v = e.target.value.replace(/[^0-9]/g, '');
                            update(i, { reorder: v === '' ? null : Number(v) });
                          }}
                          placeholder="e.g. 12"
                        />
                      </label>
                      <label>
                        <span className="ai-mate-label">Vendor</span>
                        <input
                          className="ai-mate-input"
                          value={it.vendor ?? ''}
                          onChange={(e) => update(i, { vendor: e.target.value || null })}
                          placeholder="e.g. Costco"
                        />
                      </label>
                      <label>
                        <span className="ai-mate-label">Unit price ($)</span>
                        <input
                          className="ai-mate-input"
                          inputMode="decimal"
                          value={it.unitCost ?? ''}
                          onChange={(e) => {
                            const v = e.target.value.replace(/[^0-9.]/g, '');
                            update(i, { unitCost: v === '' ? null : Number(v) });
                          }}
                          placeholder="e.g. 4.99"
                        />
                      </label>
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
        {canUndo && lastRemoved && (
          <div className="ai-undo">
            <span>Removed “{lastRemoved.item.name.trim() || 'item'}”.</span>
            <button type="button" className="ai-undo-btn" onClick={undoRemove}>
              Undo
            </button>
          </div>
        )}
        {error && <div className="ai-error">{error}</div>}
      </div>

      <div className="ai-sheet-foot">
        <button type="button" className="ai-cancel" onClick={onCancel} disabled={busy}>
          {cancelLabel}
        </button>
        <div className="ai-summary">
          <span className={ready ? 'ai-summary-dot is-ready' : 'ai-summary-dot'} />
          {ready
            ? `Ready · ${items.length} item${items.length === 1 ? '' : 's'}`
            : items.length === 0
              ? 'Keep at least one row'
              : incomplete > 0
                ? items.some((i) => i.requiresUnit)
                  ? 'Fill in the highlighted fields — name, quantity and counting unit'
                  : `Fill in the highlighted ${incomplete === 1 ? 'box' : 'boxes'} — name and how many`
                : 'Pick a location to enable'}
        </div>
        <button className="ai-submit" disabled={busy || !ready} onClick={() => void onSubmit()}>
          {submitLabel}
          <span style={{ display: 'grid', placeItems: 'center', color: 'var(--pm-teal-300)' }}>
            <Icon name="chev" width={14} height={14} />
          </span>
        </button>
      </div>
    </>
  );
}

// A likely-duplicate existing item surfaced by /api/inventory/duplicate-check
// (PM-174 backend / PM-282 UI, ported here from the retired "Type it in" form).
// Mirrors the endpoint's ScoredItem, minus the trigram score the prompt doesn't need.
interface DupCandidate {
  itemId: string;
  displayName: string;
  roomName: string | null;
}

// Compact readout of a row's optional details so prefilled values (parsed from
// the user's own words) are visible without opening the panel.
function detailsSummary(it: ParsedItem): string {
  const parts: string[] = [];
  if (it.brand) parts.push(it.brand);
  if (it.reorder != null) parts.push(`reorder at ${it.reorder}`);
  if (it.vendor) parts.push(it.vendor);
  if (it.unitCost != null) parts.push(`$${it.unitCost}`);
  return parts.length ? `· ${parts.join(' · ')}` : '';
}

// ── Footer (shared by single-step flows) ────────────────────────
function Footer({
  ready,
  readyLabel,
  submitLabel,
  onSubmit,
  onCancel,
  disabled,
}: {
  ready: boolean;
  readyLabel: string;
  submitLabel: string;
  onSubmit: () => void | Promise<void>;
  onCancel: () => void;
  disabled: boolean;
}) {
  return (
    <div className="ai-sheet-foot">
      <button type="button" className="ai-cancel" onClick={onCancel} disabled={disabled}>
        Cancel
      </button>
      <div className="ai-summary">
        <span className={ready ? 'ai-summary-dot is-ready' : 'ai-summary-dot'} />
        {readyLabel}
      </div>
      <button className="ai-submit" disabled={disabled || !ready} onClick={() => void onSubmit()}>
        {submitLabel}
        <span
          style={{
            display: 'grid',
            placeItems: 'center',
            color: ready ? 'var(--pm-teal-300)' : 'var(--pm-ink-3)',
          }}
        >
          <Icon name="chev" width={14} height={14} />
        </span>
      </button>
    </div>
  );
}

// ── Icons ───────────────────────────────────────────────────────
type IconName =
  | 'close'
  | 'camera'
  | 'invoice'
  | 'sparkle'
  | 'upload'
  | 'chev'
  | 'chevDn'
  | 'trash'
  | 'mic'
  | 'maximize';

function Icon({
  name,
  width = 18,
  height = 18,
}: {
  name: IconName;
  width?: number;
  height?: number;
}): ReactNode {
  const common = {
    viewBox: '0 0 24 24',
    width,
    height,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
  } as const;
  switch (name) {
    case 'close':
      return (
        <svg {...common}>
          <path d="m6 6 12 12M18 6 6 18" />
        </svg>
      );
    case 'maximize':
      return (
        <svg {...common} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M16 21h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />
        </svg>
      );
    case 'camera':
      return (
        <svg {...common} strokeWidth={1.6}>
          <path d="M4 8h3l2-2h6l2 2h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" />
          <circle cx="12" cy="13" r="4" />
        </svg>
      );
    case 'invoice':
      return (
        <svg {...common} strokeWidth={1.6}>
          <path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6M9 16h4" />
        </svg>
      );
    case 'sparkle':
      return (
        <svg {...common} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M5.6 18.4l2.8-2.8M15.6 8.4l2.8-2.8" />
        </svg>
      );
    case 'upload':
      return (
        <svg {...common} strokeWidth={1.6}>
          <path d="M12 4v12M7 9l5-5 5 5M4 20h16" />
        </svg>
      );
    case 'chev':
      return (
        <svg {...common} strokeWidth={1.8}>
          <path d="m9 6 6 6-6 6" />
        </svg>
      );
    case 'chevDn':
      return (
        <svg {...common} strokeWidth={1.8}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      );
    case 'trash':
      return (
        <svg {...common}>
          <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" />
        </svg>
      );
    case 'mic':
      return (
        <svg {...common} strokeWidth={1.7}>
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6" />
        </svg>
      );
  }
}

function MateAvatar({ size = 28 }: { size?: number }) {
  return (
    <span className="ai-mate-avatar" style={{ width: size, height: size }}>
      <span className="ai-mate-avatar-inner" style={{ width: size - 6, height: size - 6 }}>
        <Icon name="sparkle" width={Math.round(size * 0.42)} height={Math.round(size * 0.42)} />
      </span>
    </span>
  );
}
