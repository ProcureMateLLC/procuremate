import type { AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import {
  decimalToMinor,
  type CountConfidence,
  type InvoiceDocumentV2,
} from '@procuremate/shared-types';
import { normalizeCategoryInput } from '@/components/inventory/category-icon';
import { extractInvoiceFile } from '@/lib/invoices/upload-client';
import { uploadForProcessing } from '@/lib/uploads/client';

/**
 * Add-inventory IO abstraction.
 *
 * Centralizes the only thing that differs between the authenticated add-item
 * sheet and the public room-QR guest upload: which endpoints the flows POST to
 * and what "done" means. The flow components (`PhotoFlow`/`MateFlow`/
 * `InvoiceFlow` in `add-item-sheet.tsx`) call these methods instead of hardcoded
 * `fetch`es so they branch on auth-vs-guest as little as possible.
 *
 * - `createAuthedApi(router)` — the default: existing endpoints + `/inventory` nav.
 * - `createGuestApi(onSuccess)` — guest: `/api/room-qr/*`; the room comes from the
 *   QR cookie server-side, so `confirmItems` ignores `locationId`.
 */

export interface ParsedItem {
  name: string;
  /** null = the parse couldn't tell; the confirm step requires the user to fill it in. */
  quantity: number | null;
  unit: string;
  // Auto-assigned by the parse step; carried through to the confirm POST so the
  // stocked item gets a category without the user having to pick one.
  category?: string;
  // Optional details (PM-294) — parsed when the user states them, editable on the
  // confirm step's "Details" expander. Authed only; the guest confirm strips them.
  brand?: string | null;
  vendor?: string | null;
  reorder?: number | null;
  /** Manually-entered real unit price (PM-257), or null when left blank. */
  unitCost?: number | null;
  /**
   * Screen-only marks (PM-639), never sent to the server: `'photo'` when the
   * quantity was read off a shelf photo rather than typed by a person, and the
   * reader's own confidence in that count. A review list tags such a count for
   * checking until the person edits it.
   */
  countSource?: 'photo';
  countConfidence?: CountConfidence;
  /** Invoice drafts cannot supply a default counting unit. Screen-only. */
  requiresUnit?: boolean;
  /** Capture issues remain visible at the existing manual stock review step. */
  invoiceReview?: string[];
}

/**
 * Carries a shelf read's count provenance onto its rows. Only a quantity the
 * photo actually supplied is a photo count; a null quantity is simply missing.
 */
function markPhotoCounts(items: ParsedItem[]): ParsedItem[] {
  return items.map((item) => {
    const raw = (item as { count_confidence?: unknown }).count_confidence;
    const confidence = raw === 'high' || raw === 'low' ? raw : undefined;
    return {
      ...item,
      ...(item.quantity != null ? { countSource: 'photo' as const } : {}),
      ...(confidence ? { countConfidence: confidence } : {}),
    };
  });
}

export interface AddInventoryApi {
  photoParse(file: File): Promise<ParsedItem[]>;
  describeParse(message: string): Promise<ParsedItem[]>;
  invoiceExtract(file: File): Promise<ParsedItem[]>;
  confirmItems(items: ParsedItem[], locationId: string | null): Promise<void>;
  onDone(): void;
}

// The confirm step blocks submit until every row has a name and a quantity ≥ 1,
// so this filter is a wire-level safety net, not a UX path.
function completeRows(items: ParsedItem[]): ParsedItem[] {
  if (
    items.some(
      (i) =>
        i.requiresUnit &&
        (!i.unit.trim() || !Number.isSafeInteger(i.quantity) || (i.quantity ?? 0) <= 0),
    )
  ) {
    throw new Error('Check each invoice quantity and counting unit before adding stock.');
  }
  return items.filter((i) => i.name.trim() && (i.quantity ?? 0) > 0);
}

// Wrap fetch so a genuine transport failure (fetch rejects) surfaces a friendly
// message, while a reachable-but-error response still flows through unwrap() to
// carry the server's specific error text.
//
// This message must stay narrow. It used to catch the oversized-upload case too:
// Vercel kills a >4.5 MB body at the edge, iOS Safari turns that reset into a
// rejected fetch, and the user was told to check their wifi over a file-size
// problem — with no server log anywhere to contradict it. Oversized uploads now
// never reach here (lib/uploads/client.ts routes them to Storage and throws a
// typed UploadTooLargeError), so a rejection here really is the connection.
async function safeFetch(input: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new Error('Something went wrong — check your connection and try again.');
  }
}

async function unwrap<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    data?: T;
    error?: { message?: string };
  } | null;
  if (!res.ok || !body?.ok)
    throw new Error(body?.error?.message ?? 'Something went wrong. Please try again.');
  return body.data as T;
}

export function createAuthedApi(
  router: AppRouterInstance,
  returnHref = '/inventory',
): AddInventoryApi {
  return {
    async photoParse(file) {
      // Routes itself: inline for a small photo, direct-to-Storage for one the
      // function body limit would otherwise destroy at the edge.
      return markPhotoCounts(
        (
          await unwrap<{ items: ParsedItem[] }>(
            await uploadForProcessing({
              file,
              resource: 'shelf-photo',
              endpoint: '/api/inventory/photo-parse',
            }),
          )
        ).items,
      );
    },
    async describeParse(message) {
      return (
        await unwrap<{ items: ParsedItem[] }>(
          await safeFetch('/api/chat/parse', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message }),
          }),
        )
      ).items;
    },
    // This is the existing manual receiving flow, not purchase/payment posting.
    // Keep source units; never turn a case or an unknown quantity into "one each".
    async invoiceExtract(file) {
      const { extracted } = await extractInvoiceFile(file);
      return invoiceItemsFromDocument(extracted);
    },
    async confirmItems(items, locationId) {
      await confirmAuthedItems(items, locationId);
    },
    onDone() {
      router.push(returnHref);
      router.refresh();
    },
  };
}

/** Financial review hands source fields to the existing explicit receiving form. */
export function invoiceItemsFromDocument(extracted: InvoiceDocumentV2): ParsedItem[] {
  if (!['invoice', 'receipt'].includes(extracted.document_type)) {
    throw new Error(
      'This document cannot add stock. Use an invoice or receipt for items you received.',
    );
  }
  return extracted.lines.map((line) => ({
    name: line.description,
    quantity:
      line.quantity !== null &&
      Number.isSafeInteger(Number(line.quantity)) &&
      Number(line.quantity) > 0 &&
      Number(line.quantity) <= 2_147_483_647
        ? Number(line.quantity)
        : null,
    unit: line.unit ?? '',
    requiresUnit: true,
    invoiceReview: extracted.trust.issues,
    brand: line.product.brand,
    vendor: extracted.vendor_name,
    unitCost: line.unit ? invoiceUnitCost(extracted.currency, line.unit_price) : null,
  }));
}
async function confirmAuthedItems(items: ParsedItem[], locationId: string | null): Promise<void> {
  await unwrap(
    await safeFetch('/api/chat/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: completeRows(items).map((i) => ({
          name: i.name,
          quantity: i.quantity,
          unit: i.unit,
          // Normalize the free-typed category once here (canonical label/id →
          // stored id, else trimmed text) so the input can keep raw keystrokes
          // — trimming on every change ate spaces in multi-word names.
          category: normalizeCategoryInput(i.category ?? '') ?? undefined,
          brand: i.brand ?? null,
          vendor: i.vendor ?? null,
          reorder_point: i.reorder ?? null,
          unit_cost: i.unitCost ?? null,
        })),
        location_id: locationId,
      }),
    }),
  );
}

/** The existing stock form stores USD at two decimal places. No conversion or rounding. */
function invoiceUnitCost(currency: string | null, value: string | null): number | null {
  if (currency !== 'USD' || value === null) return null;
  try {
    const minor = Number(decimalToMinor(value, 2));
    return Number.isSafeInteger(minor) && minor >= 0 ? minor / 100 : null;
  } catch {
    return null;
  }
}

export function createGuestApi(onSuccess: () => void): AddInventoryApi {
  return {
    async photoParse(file) {
      return markPhotoCounts(
        (
          await unwrap<{ items: ParsedItem[] }>(
            await uploadForProcessing({
              file,
              resource: 'shelf-photo',
              endpoint: '/api/room-qr/photo-parse',
              signEndpoint: '/api/room-qr/upload-sign',
            }),
          )
        ).items,
      );
    },
    async describeParse(message) {
      return (
        await unwrap<{ items: ParsedItem[] }>(
          await safeFetch('/api/room-qr/parse', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message }),
          }),
        )
      ).items;
    },
    async invoiceExtract(file) {
      // Scanned invoice PDFs are routinely well over the function body limit —
      // this is the path that most needs direct-to-Storage.
      return (
        await unwrap<{ items: ParsedItem[] }>(
          await uploadForProcessing({
            file,
            resource: 'invoice',
            endpoint: '/api/room-qr/invoice-extract',
            signEndpoint: '/api/room-qr/upload-sign',
          }),
        )
      ).items;
    },
    // The guest's room is fixed by the QR cookie server-side, so locationId is
    // ignored — and guests never set pricing/vendor details, so only the core
    // fields go over the wire.
    async confirmItems(items) {
      await unwrap(
        await safeFetch('/api/room-qr/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: completeRows(items).map((i) => ({
              name: i.name,
              quantity: i.quantity,
              unit: i.unit,
              category: normalizeCategoryInput(i.category ?? '') ?? undefined,
            })),
          }),
        }),
      );
    },
    onDone() {
      onSuccess();
    },
  };
}
