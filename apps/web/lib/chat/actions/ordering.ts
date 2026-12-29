/**
 * Ordering: the store-connections read and the `place-order` action.
 *
 * `list-retailer-connections` mirrors GET /api/ordering/connections — the only
 * route in the ordering group with no env gate and no role gate — so the tool
 * carries none either. It answers a real dead end ("can we even order from
 * Amazon?") that is otherwise only answerable by opening the cart drawer or the
 * Settings → Purchasing grid.
 *
 * A linked store is only half that answer. Whether THIS person can order at all
 * is decided by the Restock gate — the preview allowlist, checked per session
 * (Marketplace is included in every plan) — which the Buy board page and POST
 * /api/ordering/orders both apply. The read is not refused by that gate (that
 * would leave the question with no answer); it reports it, through the same
 * `requireRestockAccess` the sibling purchasing tools are refused with, so
 * "Amazon is connected" never reaches someone the Buy board shows a coming-soon
 * panel without saying so.
 *
 * `place-order` is the assistant's purchasing action (decided 2026-09-22; spec
 * docs/superpowers/specs/2026-09-22-zinc-purchasing-and-sourcing-design.md).
 * Argus PREPARES one product's order — the item, the store, the price per pack,
 * the delivery building — as a card; nothing is bought until the person
 * confirms it, and the confirm places the order through `placeRestockOrder`,
 * the SAME seam the cart's checkout route calls, on the customer's own
 * connected store account. It is admin-only and on the procurement gate, exactly
 * as the route is. Connecting or disconnecting a store stays out of reach: that
 * body carries the user's store password and TOTP secret, which a card must
 * never hold.
 */
import { z } from 'zod';
import type { SessionContext } from '@/lib/auth/session';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { landedPackPrice, normalizePackSize, packNoun } from '@/lib/buy/pack';
import { searchInventoryFuzzy } from '@/lib/inventory/fuzzy-search';
import { loadConnections } from '@/lib/ordering/connections-load';
import { missingOrderingEnv } from '@/lib/ordering/config';
import { computeMaxPriceCents, toCents } from '@procuremate/shared-types';
import {
  OrderRefusal,
  placeRestockOrder,
  type PlaceOrderOutcome,
} from '@/lib/ordering/place-order';
import { OrderProviderError, type ShipTo } from '@/lib/ordering/provider';
import {
  detectRetailer,
  isOrderableRetailer,
  retailerLabel,
  SUPPORTED_RETAILERS,
  type RetailerKey,
} from '@/lib/ordering/retailer';
import { loadShipToOptions, type ShipToOption } from '@/lib/ordering/ship-to-load';
import { loadVendorOffers } from '@/lib/pricing/vendor-offers-load';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ToolError } from '@/lib/chat/sanitize';
import type { ActionContext, ActionDefinition, ReadDefinition } from './index';

/**
 * The store grid's own three states (components/settings/retailer-connections),
 * so the two surfaces can never disagree about what "connected" means. Only an
 * `active` connection can place an order — the ordering RPC selects on exactly
 * that — so `needs_reauth` and `disabled` collapse into one "fix this" state
 * rather than reading as two kinds of ready.
 */
type StoreStatus = 'connected' | 'needs_reconnecting' | 'not_connected';

interface StoreConnection {
  retailer: string;
  store: string;
  status: StoreStatus;
  /**
   * When the account was last linked. NOT a health check: `status` is written
   * `active` at connect time and nothing ever moves it, so this is the age of
   * the link, not of a verification.
   */
  connectedAt: string | null;
}

/**
 * Said in the data rather than left to the model to infer, because "Amazon:
 * connected" invites a promise the rail cannot keep.
 */
const CONNECTED_MEANS =
  'Connected means someone linked that store account to this workspace. ProcureMate does not re-check it afterwards, so a store can read connected and still fail at checkout — for example if the password changed at the store.';

const OPEN_NOTE = `${CONNECTED_MEANS} Linking and unlinking happen in Settings → Purchasing. An order is placed from the cart on the Buy board, or with place-order for one product from a connected store.`;

/** Only used when the gate's refusal carries no sentence of its own. */
const UNAVAILABLE_FALLBACK = 'Ordering is not switched on for this account yet.';

function closedNote(reason: string): string {
  return `Ordering in ProcureMate is not open to you yet, whatever each store below reads: ${reason} Until it is, the Buy board shows you no cart and place-order is refused, so these items are bought the usual way — do not send the user there to place an order. ${CONNECTED_MEANS}`;
}

/**
 * Whether this session may order, and the gate's own sentence when it may not.
 *
 * The sentence is the gate's rather than one written here, so the reason Argus
 * gives on this read ("Restock is coming soon.") is word for word the one it
 * relays when list-active-recs or place-order is refused for the same person.
 *
 * Judged on the turn's own session, as the loop's gates are: this read runs many
 * model steps in, and a fresh lookup that misses an expiring token reads as "no
 * session" — which the gate admits.
 */
async function orderingAccess(
  session: SessionContext,
): Promise<{ open: true } | { open: false; reason: string }> {
  const gated = await requireRestockAccess(session);
  if (!gated) return { open: true };
  let reason = UNAVAILABLE_FALLBACK;
  try {
    const body = (await gated.json()) as { error?: { message?: unknown } } | null;
    const message = body?.error?.message;
    if (typeof message === 'string' && message.trim() !== '') reason = message;
  } catch {
    // A refusal with no JSON body is still a refusal — keep the fallback
    // sentence rather than reading the stores as orderable.
  }
  return { open: false, reason };
}

export const listRetailerConnectionsRead: ReadDefinition<Record<string, never>> = {
  tool: {
    name: 'list-retailer-connections',
    description:
      "Which stores this workspace can order from, whether each is linked to an account (retailer, store, status: connected / needs_reconnecting / not_connected, connectedAt), and whether ordering in ProcureMate is open to THIS user at all (orderingOpenToYou, orderingUnavailableReason). Use for 'can we order from Amazon', 'are our stores set up', and before place-order, so the answer is not a dead end. When orderingOpenToYou is false, lead with that and its reason: a connected store does not let this person order, the Buy board shows them no cart, place-order is refused, and the items are bought the usual way. The list is the complete set of stores the ordering rail supports — a store that is absent (Costco, Staples, a medical supplier) is one it cannot order from at all, and those are bought the usual way. Read-only: you cannot connect or disconnect a store; say in words where that happens — Settings → Purchasing. An order for one product from a connected store is place-order; a multi-item cart is the Buy board. Connected is not a live check, so never promise an order will go through.",
    inputSchema: z.object({}),
  },
  async run(ctx: ActionContext) {
    const [connections, access] = await Promise.all([
      loadConnections(ctx.sb, ctx.session.organizationId),
      orderingAccess(ctx.session),
    ]);
    const byRetailer = new Map(connections.map((c) => [c.retailer, c]));
    // Driven by SUPPORTED_RETAILERS, never by the rows: a store with no row is
    // the answer to "can we order from X", and a row the loader dropped (a
    // retailer the rail retired) must not come back as an eighth store.
    const stores: StoreConnection[] = SUPPORTED_RETAILERS.map((key) => {
      const conn = byRetailer.get(key);
      return {
        retailer: key,
        store: retailerLabel(key),
        status:
          conn === undefined
            ? 'not_connected'
            : conn.status === 'active'
              ? 'connected'
              : 'needs_reconnecting',
        connectedAt: conn?.lastVerifiedAt ?? null,
      };
    });
    const connected = stores.filter((s) => s.status === 'connected').length;
    return {
      data: {
        orderingOpenToYou: access.open,
        orderingUnavailableReason: access.open ? null : access.reason,
        stores,
        note: access.open ? OPEN_NOTE : closedNote(access.reason),
      },
      // The store list is a fixed-length constant, so its length would say the
      // same thing on every call. The number that varies — and the one the read
      // exists to answer — is how many stores this person can actually order
      // from: the connected ones, and none while ordering is closed to them.
      resultCount: access.open ? connected : 0,
    };
  },
};

// ── place-order ─────────────────────────────────────────────────────────────

const placeOrderInput = z.object({
  // Trimmed before min(1): an all-whitespace name would otherwise become an
  // empty needle that matches the first item in inventory.
  item: z
    .string()
    .trim()
    .min(1)
    .describe('The product as the user named it; matched against tracked inventory.'),
  packs: z
    .number()
    .int()
    .positive()
    .max(100)
    .describe('How many packs to order — a pack is what the store sells as one listing.'),
  store: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "The store to buy from when the user named one ('Amazon', 'Walmart'). Omit to use the cheapest connected store that sells the product.",
    ),
  building: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'The building to deliver to when the user named one. Omit when the workspace has one building with a full delivery address.',
    ),
});

const placeOrderPayload = z.object({
  inventoryItemId: z.string().uuid(),
  vendorId: z.string().uuid(),
  retailer: z.string().refine(isOrderableRetailer, 'Unsupported retailer'),
  productUrl: z.string().url(),
  packSize: z.number().int().positive(),
  /** What one pack costs at that store, in integer cents — the amount packs multiplies. */
  packPriceCents: z.number().int().positive(),
  /** The card's editable number. */
  packs: z.number().int().positive().max(100),
  locationId: z.string().uuid(),
});

type PlaceOrderPayload = z.infer<typeof placeOrderPayload>;

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** A building an order can actually ship to: every address field present. */
type Deliverable = ShipToOption & { shipTo: ShipTo };

/** Letters only, lower-cased: "The Home Depot", "home depot" and "homedepot" agree. */
const storeKey = (value: string) => value.toLowerCase().replace(/[^a-z]/g, '');

function resolveStore(named: string): RetailerKey | null {
  const wanted = storeKey(named);
  if (!wanted) return null;
  return (
    SUPPORTED_RETAILERS.find(
      (key) =>
        storeKey(key) === wanted ||
        storeKey(retailerLabel(key)) === wanted ||
        storeKey(retailerLabel(key)).includes(wanted),
    ) ?? null
  );
}

export const placeOrder: ActionDefinition<z.infer<typeof placeOrderInput>, PlaceOrderPayload> = {
  kind: 'ordering.place',
  tool: {
    name: 'place-order',
    adminOnly: true,
    description:
      'Prepare an order for ONE product from a store this workspace has linked, for the user to approve on a card. Grounds the product by name against inventory, picks the cheapest current offer at a connected store (or the store the user named — check list-retailer-connections first), and the building with a full delivery address (or the one the user named). The card shows the item, store, price per pack and delivery building, with the pack count editable. Nothing is bought until the user confirms the card; the confirm places the order on their own connected store account, charged up to 5% over the subtotal for tax and delivery, and it then shows under Orders. Owners and managers only. One product per card — several products are a cart on the Buy board. Never say an order was placed until the receipt says so.',
    inputSchema: placeOrderInput,
  },
  payloadSchema: placeOrderPayload,

  async build(ctx, { item, packs, store, building }) {
    const orgId = ctx.session.organizationId;
    const { items } = await searchInventoryFuzzy(ctx.sb, orgId, item, { limit: 1 });
    const hit = items[0];
    if (!hit) {
      throw new ToolError(
        'not found',
        `No tracked item named "${item}" — ask the user which product, or add it first.`,
      );
    }

    const [offers, connections, shipTo] = await Promise.all([
      loadVendorOffers(ctx.sb, orgId, hit.id),
      loadConnections(ctx.sb, orgId),
      loadShipToOptions(ctx.sb, orgId),
    ]);
    const connected = new Set(
      connections.filter((c) => c.status === 'active').map((c) => c.retailer),
    );
    const connectedLabels = [...connected].map((key) => retailerLabel(key));

    let wantedStore: RetailerKey | null = null;
    if (store) {
      wantedStore = resolveStore(store);
      if (!wantedStore) {
        throw new ToolError(
          'invalid input',
          `ProcureMate cannot order from "${store}". Stores it can order from: ${SUPPORTED_RETAILERS.map(retailerLabel).join(', ')}.`,
        );
      }
      if (!connected.has(wantedStore)) {
        throw new ToolError(
          'invalid input',
          `${retailerLabel(wantedStore)} is not linked to this workspace — link it in Settings → Purchasing first.`,
        );
      }
    }

    // An offer is orderable only when its product page resolves to a supported
    // retailer AND that retailer is connected (PM-290: a scraped offer must
    // never look purchasable), and its vendor does not require verification
    // first (retailer_order_prepare refuses those — Compare stores applies the
    // same rule). Offers arrive cheapest landed unit first, so the first match
    // is the one the Buy board would quote as the best price.
    const candidates = offers.flatMap((offer) => {
      const listing = detectRetailer(offer.sourceUrl);
      if (!listing || !connected.has(listing.retailer) || offer.verifyBeforeOrdering) return [];
      if (wantedStore && listing.retailer !== wantedStore) return [];
      return [{ offer, listing }];
    });
    const chosen = candidates[0];
    if (!chosen) {
      if (connected.size === 0) {
        throw new ToolError(
          'invalid input',
          'No store is linked to this workspace yet — link one in Settings → Purchasing, or buy it the usual way.',
        );
      }
      throw new ToolError(
        'not found',
        wantedStore
          ? `No current ${retailerLabel(wantedStore)} offer for ${hit.display_name} — run "Find a store" on the Buy board first.`
          : `No current offer for ${hit.display_name} at a linked store (${connectedLabels.join(', ')}) — run "Find a store" on the Buy board first, or buy it the usual way.`,
      );
    }

    // The delivery building: the one the user named, else the one building with
    // a full address. Several complete buildings is a question, never a guess.
    const complete = shipTo.filter((o): o is Deliverable => o.shipTo !== null);
    let destination: Deliverable;
    if (building) {
      const needle = building.toLowerCase();
      const named = shipTo.find((o) => o.name.toLowerCase().includes(needle));
      if (!named) {
        throw new ToolError(
          'not found',
          `No building named "${building}" — buildings: ${shipTo.map((o) => o.name).join(', ')}.`,
        );
      }
      if (!named.shipTo) {
        throw new ToolError(
          'invalid input',
          `${named.name} has no full delivery address yet — add it in Settings → Purchasing first.`,
        );
      }
      destination = { ...named, shipTo: named.shipTo };
    } else {
      const [only, second] = complete;
      if (!only) {
        throw new ToolError(
          'invalid input',
          'No building has a full delivery address yet — add one in Settings → Purchasing first.',
        );
      }
      if (second) {
        throw new ToolError(
          'invalid input',
          `Which building should it be delivered to? ${complete.map((o) => o.name).join(', ')}.`,
        );
      }
      destination = only;
    }

    const packSize = normalizePackSize(chosen.offer.packSize);
    // Same half-up cents rounding as the cart, so the card, the approved total
    // and the ceiling sent to the store all describe one pack price.
    const packPriceCents = toCents(landedPackPrice(chosen.offer.landedUnit, packSize));
    if (packPriceCents <= 0) {
      throw new ToolError(
        'invalid input',
        `${hit.display_name} has no usable price at ${retailerLabel(chosen.listing.retailer)} — run "Find a store" on the Buy board first.`,
      );
    }
    const label = retailerLabel(chosen.listing.retailer);
    const address = destination.shipTo;

    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'ordering.place',
        display: {
          title: `Order ${hit.display_name} from ${label}`,
          rows: [
            {
              label: 'Item',
              value: packSize > 1 ? `${hit.display_name} · pack of ${packSize}` : hit.display_name,
            },
            { label: 'Store', value: label },
            {
              label: 'Price',
              value: `${money(packPriceCents)} per ${packSize > 1 ? 'pack' : 'unit'}`,
            },
            {
              label: 'Deliver to',
              value: `${destination.name} — ${address.line1}, ${address.city} ${address.state}`,
            },
            { label: 'Payment', value: `Your connected ${label} account` },
          ],
          consequence: `Places a real order on your ${label} account, charged up to 5% over the subtotal for tax and delivery. Counts update when the delivery is checked in.`,
        },
        payload: {
          inventoryItemId: hit.id,
          vendorId: chosen.offer.vendorId,
          retailer: chosen.listing.retailer,
          productUrl: chosen.listing.url,
          packSize,
          packPriceCents,
          packs,
          locationId: destination.locationId,
        },
        numbers: [{ key: 'packs', label: packSize > 1 ? 'Packs' : 'Units', value: packs, min: 1 }],
      },
    };
  },

  async confirm(ctx, payload) {
    const orgId = ctx.session.organizationId;
    const retailer = payload.retailer;
    const label = retailerLabel(retailer);

    const missing = missingOrderingEnv();
    if (missing) {
      throw new ToolError(
        'invalid input',
        'ordering is not switched on for this workspace yet — ask your admin to finish setting up purchasing',
      );
    }
    // The money limiter the checkout route applies, failing closed: a card must
    // not be a way around it.
    const limited = await checkRateLimit(rateLimiters.ordering, ctx.session.userId);
    if (limited) {
      throw new ToolError(
        'invalid input',
        limited.status === 503
          ? 'ordering is temporarily unavailable — try again shortly'
          : 'too many orders in a minute — try again shortly',
      );
    }

    // The name is read fresh, org-scoped, rather than carried in the payload:
    // the receipt reflects the item as it is now, and an item id that is not
    // this org's stops here, before any write.
    const { data: item, error } = await ctx.sb
      .from('inventory_items')
      .select('display_name')
      .eq('organization_id', orgId)
      .eq('id', payload.inventoryItemId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!item) throw new ToolError('not found', 'that item is no longer in inventory');

    const connections = await loadConnections(ctx.sb, orgId);
    if (
      !connections.some(
        (connection) => connection.retailer === retailer && connection.status === 'active',
      )
    ) {
      throw new ToolError(
        'invalid input',
        `${label} is no longer linked to this workspace — link it again in Settings → Purchasing`,
      );
    }

    const line = { unitPriceCents: payload.packPriceCents, quantity: payload.packs };
    const approvedTotalCents = computeMaxPriceCents([line], 0);
    let outcome: PlaceOrderOutcome;
    try {
      outcome = await placeRestockOrder(ctx.sb, createServiceRoleClient(), {
        organizationId: orgId,
        locationId: payload.locationId,
        lines: [
          {
            recommendationId: null,
            inventoryItemId: payload.inventoryItemId,
            productUrl: payload.productUrl,
            quantity: payload.packs,
            packSize: payload.packSize,
            vendorId: payload.vendorId,
            // The store sells the pack, so the pack price is the line price —
            // exactly what the cart drawer sends.
            unitPriceDollars: payload.packPriceCents / 100,
          },
        ],
        approvedTotalCents,
      });
    } catch (err) {
      // The seam refused it — before anything was sent, or the store turned it
      // down: nothing was charged, and the sentence is the cart's own.
      if (err instanceof OrderRefusal) throw new ToolError('invalid input', err.message);
      if (err instanceof OrderProviderError) {
        // A timeout or a network drop may mean the order WAS placed (a lost
        // response), so this must never claim it wasn't.
        throw new ToolError(
          'invalid input',
          `the order could not be confirmed with ${label} — check Orders before trying again; it may already be placed`,
        );
      }
      throw err;
    }

    const packsWord = packNoun(payload.packs, payload.packSize);
    if (['failed', 'cancelled', 'order_failed', 'cancelled_by_retailer'].includes(outcome.status)) {
      throw new ToolError(
        'invalid input',
        `${label} didn't complete the order for ${item.display_name}, so nothing was bought. See why under Orders, then try again with the same items.`,
      );
    }
    if (outcome.alreadyPlaced) {
      return `✓ That ${label} order for ${item.display_name} was already placed today${outcome.providerOrderId ? ` (order ${outcome.providerOrderId})` : ''} — nothing new was charged. It's under Orders.`;
    }
    return `✓ Ordered ${payload.packs} ${packsWord} of ${item.display_name} from ${label} on your ${label} account — up to ${money(computeMaxPriceCents([line]))} including tax and delivery. It's under Orders; counts update when the delivery is checked in.`;
  },
};
