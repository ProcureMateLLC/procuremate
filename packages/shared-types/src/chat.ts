import type { MobileDestination, MobileWebDestination } from './mobile';

/** JSON contracts persisted by Argus and emitted over its SSE stream. */
export interface ReadSummary {
  tool: string;
  resultCount: number;
}

export interface ParsedItem {
  name: string;
  quantity: number;
  unit: string;
  category?: string;
  identifier?: { kind: 'ndc' | 'upc' | 'gtin' | 'ean' | 'mpn'; value: string };
}

export interface ConfirmInvoiceLine {
  inventoryItemId: string;
  displayName: string;
  quantity: number;
  unitPrice: number | null;
}

export type FileAction = 'create-invoice' | 'save-receipt' | 'add-inventory' | 'ignore';

export interface ChatAttachmentRef {
  path: string;
  mime: string;
  name: string;
}

export interface FileIntakeSummary {
  vendorName?: string;
  date?: string;
  total?: number | null;
  lineItemCount?: number;
  items?: ParsedItem[];
}

export interface EditInventoryDiff {
  displayName?: { from: string; to: string };
  category?: { from: string | null; to: string };
  unit?: { from: string | null; to: string };
  reorderPoint?: { from: number | null; to: number };
  primaryVendor?: { from: string | null; to: string };
}

/** One label/value line on a generic action card. */
export interface ActionRow {
  label: string;
  value: string;
}

/**
 * A number on a generic action card the user may correct before confirming.
 * `key` names the top-level field of the action's payload it overrides.
 */
export interface ActionEditableNumber {
  key: string;
  label: string;
  value: number;
  min?: number;
}

/**
 * The generic action envelope. Every action added after the first seventeen
 * bespoke proposal variants travels in this one shape: the server keeps the
 * action fully typed (its own input schema, builder, and confirm dispatcher
 * calling the same engine the UI button calls), while both clients render the
 * `display` block with ONE card component and never dispatch on `kind`.
 * `payload` is opaque to clients — persisted with the proposal, re-validated
 * against the action's schema at confirm, and only ever changed through
 * `numbers`, which the confirm route re-applies server-side. A builder never
 * repeats an editable number among `display.rows`: the card renders each
 * number itself (a field while live, a plain line once resolved), so one
 * figure is never shown twice under two labels.
 */
export interface ActionProposal {
  tool: 'action';
  kind: string;
  display: {
    title: string;
    rows: ActionRow[];
    /** What the action does that is not obvious from the rows ("lands in Receiving"). */
    consequence?: string;
  };
  payload: Record<string, unknown>;
  numbers?: ActionEditableNumber[];
}

export type WriteProposal =
  | ActionProposal
  | { tool: 'add-inventory'; items: ParsedItem[]; roomId: string | null; roomName: string | null }
  | { tool: 'remember'; content: string }
  | { tool: 'forget'; memoryId: string; content: string }
  | { tool: 'adjust-quantity'; itemId: string; itemName: string; delta: number; reason: string }
  | { tool: 'soft-remove-item'; itemId: string; itemName: string; reason: string }
  | {
      tool: 'move-stock';
      itemId: string;
      itemName: string;
      fromRoomName: string;
      toRoomId: string;
      toRoomName: string;
      quantity: number;
    }
  | { tool: 'snooze-rec'; recId: string; humanLabel: string; until: string }
  | { tool: 'unsnooze-rec'; recId: string; humanLabel: string }
  | { tool: 'dismiss-rec'; recId: string; humanLabel: string; note?: string }
  | {
      tool: 'accept-rec';
      recId: string;
      humanLabel: string;
      note?: string;
      suggestedVendor: string | null;
      currentVendor: string | null;
      itemId: string;
    }
  | { tool: 'set-optimization-mode'; newMode: 'smart' | 'cheapest' | 'consolidated' }
  | {
      tool: 'confirm-invoice';
      invoiceId: string;
      vendorName: string;
      lines: ConfirmInvoiceLine[];
    }
  | { tool: 'add-vendor'; name: string; website?: string; tier?: 1 | 2 | 3; notes?: string }
  | { tool: 'remove-vendor'; vendorId: string; vendorName: string }
  | { tool: 'edit-inventory'; itemId: string; itemName: string; diff: EditInventoryDiff }
  | { tool: 'find-savings'; scope: 'item'; itemId: string; itemName: string }
  | { tool: 'find-savings'; scope: 'bulk'; eligibleCount: number }
  | {
      tool: 'file-intake';
      attachment: ChatAttachmentRef;
      detected: 'invoice' | 'receipt' | 'inventory' | 'unknown';
      summary: FileIntakeSummary;
      lines: ConfirmInvoiceLine[] | null;
      available: FileAction[];
      suggested: FileAction[];
    };

/**
 * Internal paths Argus may offer as product-navigation actions.
 *
 * The phone parses a follow-up's path with a strict enum of this list, so a new
 * entry makes every installed build that predates it reject the whole message.
 * The settings paths at the end ride the version-2 bump that has not shipped
 * yet; any path added after a version-2 build is installed needs its own
 * `MOBILE_API_VERSION` bump in the same change.
 *
 * Every path here opens inside the app shell. A page rendered outside it (the
 * printable `/notice`) has no way back, so Argus sends people to the in-shell
 * page that links to it instead.
 */
export const CHAT_PRODUCT_PATHS = [
  '/dashboard?qr=1',
  '/inventory',
  '/settings?tab=members',
  '/camera',
  '/inventory/review',
  '/buy?tab=receiving',
  '/inventory?add=1',
  '/buy?tab=orders',
  '/buy',
  '/timeline?tab=reports',
  '/requests',
  '/inventory/import',
  '/buy?tab=move',
  '/buy?tab=buy',
  '/timeline',
  // Where Argus sends people for what it deliberately cannot do itself.
  '/settings/purchasing',
  '/settings/notifications',
  '/settings?tab=billing',
  '/settings/ai-usage',
  '/settings?tab=workspace',
] as const;

export type ChatProductPath = (typeof CHAT_PRODUCT_PATHS)[number];

export type FollowUpDestination =
  | {
      kind: 'product';
      path: ChatProductPath;
      mobile:
        | { kind: 'native'; destination: MobileDestination }
        | { kind: 'web_handoff'; destination: MobileWebDestination };
    }
  | { kind: 'item'; itemId: string };

export interface FollowUp {
  label: string;
  prompt: string;
  tone?: 'move';
  destination?: FollowUpDestination;
}

export type ChatMessagePayload =
  | null
  | {
      kind: 'turn';
      readSummary?: ReadSummary[];
      proposal?: WriteProposal;
      attachment?: ChatAttachmentRef;
      suggestions?: FollowUp[];
    }
  | {
      kind: 'receipt';
      proposalRef: string;
      status: 'confirmed' | 'failed' | 'cancelled';
      error?: string;
      edited?: boolean;
    };

export interface StreamedMessage {
  id: string;
  role: 'assistant';
  content: string;
  payload: ChatMessagePayload;
  created_at: string;
}

export type LoopEvent =
  | { type: 'activity'; tool: string }
  | { type: 'text'; delta: string }
  | { type: 'proposal'; proposal: WriteProposal };

export type ChatStreamEvent =
  LoopEvent | { type: 'done'; message: StreamedMessage } | { type: 'error'; message: string };

export interface ChatThreadSummary {
  id: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  last_message_preview: string | null;
  last_message_at: string | null;
  created_at: string;
}

export interface StoredChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  payload: ChatMessagePayload;
  created_at: string;
}

export interface ChatThreadDetail {
  thread: ChatThreadSummary;
  messages: StoredChatMessage[];
}

export type ChatProposalEdits =
  | { tool: 'adjust-quantity'; delta: number }
  | { tool: 'move-stock'; quantity: number }
  | { tool: 'add-inventory'; quantities: number[] }
  /** Corrections to an action envelope's `numbers`, keyed by `ActionEditableNumber.key`. */
  | { tool: 'action'; numbers: Record<string, number> };

/**
 * The restock question both apps seed Argus with (PM-542): the web item page's
 * "Ask Argus for the best option" and the phone's "Ask Argus about this". No
 * ids — Argus grounds the product name as if the person had typed it. The
 * answer rests on the should-i-buy, item-prices, list-retailer-connections and
 * place-order tools.
 */
export function buildRestockArgusPrompt({
  name,
  building,
}: {
  name: string;
  building: string | null;
}): string {
  const where = building ? ` for ${building}` : '';
  return `Find the best option to restock ${name.trim()}${where} that arrives before we run out.`;
}
