'use client';

import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';
import { downscaleImageFile } from '@/lib/images/downscale';
import type { AddInventoryApi, ParsedItem } from '@/components/inventory/add-inventory-api';

/**
 * Shared photo/text capture engine.
 *
 * One place owns: downscaling a staged photo, reading it through
 * `api.photoParse` (isolating each photo's failure so one flaky/oversized
 * shot can't discard the rows already read from the others — the same
 * per-image resilience as `snap-shelf-modal.tsx`'s batch fallback), pooling
 * detected rows into one reviewable list, and committing them through
 * `api.confirmItems`. `add-item-sheet.tsx`'s `PhotoFlow` and the onboarding
 * item-capture step (`step-items.tsx`) both drive this hook so the parse
 * loop, the downscale call, and the confirm call exist exactly once.
 *
 * Row-level review editing (renaming, changing quantity, removing a row) is
 * NOT owned here — each caller renders its own review table because the two
 * surfaces use different design systems (the app shell's `ai-*`/`pm-*`
 * classes vs onboarding's auth/marketing tokens), and "patch this array by
 * index" isn't engine logic worth centralizing. `setParsed` is exposed raw so
 * a caller with its own richer review table (duplicate-merge prompts,
 * per-row details) can still fully replace the list.
 */

export interface PhotoParseOutcome {
  /** Rows this batch actually added (never reached when every photo failed). */
  added: number;
  /** Photos in the batch that could not be read. */
  failed: number;
}

const DEFAULT_NO_ITEMS_MESSAGE =
  "Argus couldn't find any items in those photos. Try better lighting or add manually.";

export interface UsePhotoItemCaptureOptions {
  /** Shown when every photo in a batch failed and nothing was already parsed. */
  noItemsMessage?: string;
}

export interface PhotoItemCapture {
  parsed: ParsedItem[] | null;
  setParsed: Dispatch<SetStateAction<ParsedItem[] | null>>;
  busy: boolean;
  error: string | null;
  setError: Dispatch<SetStateAction<string | null>>;
  /** Downscale + parse each photo, pooling successes onto any existing rows. */
  parsePhotos(files: File[]): Promise<PhotoParseOutcome | null>;
  /** Parse a freeform description, pooling successes onto any existing rows. */
  parseText(message: string): Promise<PhotoParseOutcome | null>;
  /** Save the current rows to `locationId`. Resolves to the count saved. */
  commit(locationId: string | null): Promise<number>;
}

export function usePhotoItemCapture(
  api: Pick<AddInventoryApi, 'photoParse' | 'describeParse' | 'confirmItems'>,
  { noItemsMessage = DEFAULT_NO_ITEMS_MESSAGE }: UsePhotoItemCaptureOptions = {},
): PhotoItemCapture {
  const [parsed, setParsed] = useState<ParsedItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsePhotos = useCallback(
    async (files: File[]): Promise<PhotoParseOutcome | null> => {
      if (files.length === 0 || busy) return null;
      setError(null);
      setBusy(true);
      try {
        // Read each photo separately so one flaky/oversized photo can't
        // discard the rows already read from the others. Downscale before
        // upload: a full-res phone photo (6–12 MB) exceeds the serverless
        // request-body cap and 413s before the route runs.
        const added: ParsedItem[] = [];
        let failed = 0;
        let lastError: string | null = null;
        for (const f of files) {
          try {
            const upload = await downscaleImageFile(f);
            added.push(...(await api.photoParse(upload)));
          } catch (err) {
            failed += 1;
            lastError = err instanceof Error ? err.message : null;
          }
        }
        if (added.length === 0) {
          setError(lastError ?? noItemsMessage);
          return null;
        }
        setParsed((prev) => [...(prev ?? []), ...added]);
        return { added: added.length, failed };
      } finally {
        setBusy(false);
      }
    },
    [api, busy, noItemsMessage],
  );

  const parseText = useCallback(
    async (message: string): Promise<PhotoParseOutcome | null> => {
      const trimmed = message.trim();
      if (!trimmed || busy) return null;
      setError(null);
      setBusy(true);
      try {
        const items = await api.describeParse(trimmed);
        if (items.length === 0) {
          setError("Couldn't make out any items in that — try describing them differently.");
          return null;
        }
        setParsed((prev) => [...(prev ?? []), ...items]);
        return { added: items.length, failed: 0 };
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
        return null;
      } finally {
        setBusy(false);
      }
    },
    [api, busy],
  );

  const commit = useCallback(
    async (locationId: string | null): Promise<number> => {
      // Re-entrancy guard, restored alongside parsePhotos/parseText's: without
      // it, a commit fired while a parse (or another commit) is still in
      // flight for THIS room could race its own state — the same class of bug
      // Fix 1 isolates across rooms via remount, guarded here within a room.
      if (busy) throw new Error('Already saving — please wait.');
      if (!parsed || parsed.length === 0) throw new Error('Nothing to save yet.');
      setBusy(true);
      setError(null);
      try {
        await api.confirmItems(parsed, locationId);
        const count = parsed.length;
        setParsed(null);
        return count;
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : 'Something went wrong saving those items — check your connection and try again.',
        );
        throw err;
      } finally {
        setBusy(false);
      }
    },
    [api, busy, parsed],
  );

  return { parsed, setParsed, busy, error, setError, parsePhotos, parseText, commit };
}
