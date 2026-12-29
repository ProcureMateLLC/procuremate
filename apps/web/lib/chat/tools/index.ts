import { z } from 'zod';
import { fileIntakeInput } from './file-intake';
import { actionTools, readTools } from '@/lib/chat/actions';

type ToolKind = 'read' | 'write';

export interface ToolDescriptor {
  name: string;
  description: string;
  kind: ToolKind;
  inputSchema: z.ZodTypeAny;
  capability?: string; // a write needs this or adminOnly
  /** Owners and managers only (`canAdminister`) — the line the role-gated routes draw. */
  adminOnly?: boolean;
}

const uuid = z.string().uuid();

export const TOOLS: ToolDescriptor[] = [
  // ── reads ────────────────────────────────────────────────────────────────
  {
    name: 'list-low-stock',
    description:
      'What needs attention right now, from the same reorder engine that produces the app\'s Home dashboard numbers. `summary.buy` is EXACTLY the Home "Critical — restock now" card; `summary.attention` is the "needs attention" total in the Home summary line. Both count DISTINCT PRODUCTS facility-wide. (The Inventory page shows the same summary scoped to the selected building, and the Buy board\'s Move tab counts move lines rather than products — those legitimately differ; summary.move is not rendered on any card.) `items` is one line per product PER BUILDING, so in a multi-building org it is longer than summary.attention. Each line has verdict "restock" (the building is net short — must be purchased; carries buyQty and itemId, the neediest short room) or "move" (a sibling room has spare; carries moveQty, the moves list, and fromItemId, the LARGEST GIVING room — not the room that is short). Lines also carry the building totals and the per-room breakdown. Items with NO target level set are unmeasured and never appear as lines or in any count — `noTargetRows` says how many stock rows have no target, and you report that separately ("N items have no target set"), never as low/critical. Capped at 25 lines: check `truncated` and `linesTotal`. stockRowsWithPar/stockRowsTotal/noTargetRows count per-room stock rows, NOT products — never compare them to the summary counts.',
    kind: 'read',
    inputSchema: z.object({}),
  },
  {
    name: 'list-active-recs',
    description:
      'List active vendor-switch recommendations. Returns recId, itemId, a human label, urgency level, and estimated annual savings. ALWAYS call this before snooze-rec / unsnooze-rec / dismiss-rec / accept-rec to ground the recId.',
    kind: 'read',
    inputSchema: z.object({}),
  },
  {
    name: 'list-pending-invoices',
    description:
      'List invoices with review_status = pending. Returns id, vendor_name, total_amount.',
    kind: 'read',
    inputSchema: z.object({}),
  },
  {
    name: 'list-recent-activity',
    description:
      'Last 20 audit-log entries for this org (action, actor email, timestamp). Owner/manager only — for a staff user, or for who moved, received, or adjusted stock, use timeline-activity instead.',
    kind: 'read',
    inputSchema: z.object({}),
  },
  {
    name: 'savings-summary',
    description:
      'Sum of est_annual_savings across active recommendations. Returns total and rec count. Counts one deduplicated savings opportunity per product (matches the Buy tab total).',
    kind: 'read',
    inputSchema: z.object({}),
  },
  {
    name: 'find-feature',
    description:
      'Find and explain where a ProcureMate feature lives. MUST be used for navigation or how-to questions such as "where do I invite someone?", "how do I upload an invoice?", or "open the Move page". Matching is deterministic across a maintained product catalog with aliases. Returns a plain-language explanation, instructions, role/availability metadata, and a trusted destination only when that destination is usable by this user. Never invent or hand-write a route.',
    kind: 'read',
    inputSchema: z.object({ query: z.string().min(1).max(280) }),
  },
  {
    name: 'search-inventory',
    description:
      'Search inventory items by name. Matching is fuzzy — it tolerates spelling, spacing, and singular/plural ("bedframe" finds "Bed Frames"). Use when the user asks how much of something they have OR where an item is. Returns up to 20 matches, each with id, quantity_on_hand, reorder_point, unit, category, and the item\'s location (room) and zone when set. Each hit carries TWO verdicts: `verdict` is that ROOM\'s own stance, and `productVerdict` is the product rolled up across every room (restock > move > ok) — the same value the Inventory list pill shows. **Judge "is this a problem?" from `productVerdict`, never from `verdict` alone**: results are ordered by quantity descending, so the fullest room is first and its own `verdict` is usually "ok" even when the product is short elsewhere. "restock" = must be bought, "move" = a sibling room can cover it, "ok" = the engine wants no action. Never judge low/fine from `reorder_point` — it may be unset, and the verdicts already account for that. If `verdictsUnavailable` is true the engine read FAILED: every verdict is null and tells you nothing — say you could not check, and never present that as "ok". The id is the inventory item UUID — use it to ground itemId for find-savings.',
    kind: 'read',
    inputSchema: z.object({ query: z.string().min(1) }),
  },
  {
    name: 'items-in-location',
    description:
      'List inventory items stored in a given room/location. Use for "what\'s in the bedroom" or "show me everything in the pantry". The location name is fuzzy-matched against the org\'s rooms. Returns the matched room name and its items (id, display_name, quantity_on_hand, unit, category). If no room matches, returns the list of available room names so you can tell the user which rooms exist.',
    kind: 'read',
    inputSchema: z.object({ location: z.string().min(1) }),
  },
  {
    name: 'timeline-activity',
    description:
      'The org activity feed with WHO on every event — the accountability tool. Use for "who moved/took/received X", "what came into <room> this week", "what changed in <room> today", "what moved last week", "what did <person> do". Returns compact events (when, event type: received/consumed/adjusted/waste/sample/moved, item, quantity, room or from→to, who). Filters: `item` (name contains), `location` (room name; on a miss the result lists the available rooms — relay them and ask), `person` (name; same miss contract), `days` (window), `direction` ("in" = arrived incl. moves into the room, "out" = left incl. moves out of it, "moves" = transfers only). Reads only.',
    kind: 'read',
    inputSchema: z.object({
      item: z.string().min(1).optional(),
      location: z.string().min(1).optional(),
      person: z.string().min(1).optional(),
      days: z.number().int().min(1).max(365).optional(),
      direction: z.enum(['in', 'out', 'moves', 'all']).optional(),
    }),
  },
  {
    name: 'rebalance-check',
    description:
      'Decide whether a product needs a BUY or just an internal MOVE (rebalance before buy). Use for "should I order more gloves or move some", "do we need to buy X", "what is short in the <room>". Sums the product\'s stock across the rooms in each building and compares to the summed per-room pars: it returns BUY (with quantity) only when the building is net short, otherwise a MOVE suggestion (from the surplus room to the short room), or OK. Includes a ready-to-say `phrase`. Call this instead of guessing buy-vs-move. The item name is fuzzy-matched.',
    kind: 'read',
    inputSchema: z.object({ query: z.string().min(1) }),
  },
  {
    name: 'item-prices',
    description:
      'Show the prices we have found for ONE inventory item: the current cheapest verified offer (vendor, landed price, link), all current offers, and the price history over time. Use for "where is X cheapest", "what\'s the price history for X", "what\'s the best price for X right now". Ground the itemId via search-inventory first — never fabricate it. Only verified, source-linked prices are returned; if there are none, say so and offer to run find-savings.',
    kind: 'read',
    inputSchema: z.object({ itemId: uuid }),
  },
  {
    name: 'should-i-buy',
    description:
      'Read the same exact-product and building stock, purchase evidence and arrival-aware timing as item-intelligence. Ground itemId with search-inventory first. State scope, period and missing evidence. A verification or internal move takes priority over buying. Does not supply a seasonal price verdict or authority to order. Read-only.',
    kind: 'read',
    inputSchema: z.object({ itemId: uuid }),
  },
  {
    name: 'savings-realized',
    description:
      'How much the org has ACTUALLY saved over the last 12 months, from real prices only — the number the Savings report shows. Each delivery received into stock is valued at the drop from the item\'s previous invoice price (or its manually entered unit cost) to the invoice price paid, times the quantity received; a price that did not drop saves nothing, and a drop counts whatever caused it. Returns total (dollars saved across the last 12 months — money already saved, not a projection or an annual rate), monthly (dollars saved in each calendar month as { month: "YYYY-MM", amount }, oldest first, only months with a saving — not cumulative; the newest month is month to date and the oldest counts only its days inside the 12 months), byItem (itemName and dollars saved, largest first), and truncated (true means there were more deliveries than the read covers, so the total is a floor). Use for "how much have we saved", "how much has ProcureMate saved us", "savings by month". Accepting a recommendation adds nothing here until the item is delivered and invoiced at the lower price, and web-research price estimates never count. For savings still available use savings-summary or biggest-opportunity; for how that opportunity has changed, savings-trend.',
    kind: 'read',
    inputSchema: z.object({}),
  },
  {
    name: 'savings-trend',
    description:
      'Show how the org\'s total AVAILABLE savings opportunity has changed over time, from weekly snapshots: the series of points (date, total available savings, rec count) plus the latest, earliest, and net change. Use for "how has our available savings changed over time", "savings trend", "are we finding more savings". This is the OPPORTUNITY over time — distinct from savings-realized (money actually saved on deliveries, from invoice price drops). If there is no history yet, say snapshots are captured weekly.',
    kind: 'read',
    inputSchema: z.object({}),
  },
  {
    name: 'reorder-plan',
    description:
      'Plan what to reorder using the same source-effective, arrival-aware plans as Restock. Each row is one product in one building. Filter dated plans by daysUntilOrder, not stockout; undated rows require verification, never a precise date or zero usage. moves take priority over buying. Window defaults to this_week. Optional mode only sorts existing recommendation estimates; those are not verified comparable delivered offers or purchasing authority. Read evidence and missing-data qualifications. Read-only.',
    kind: 'read',
    inputSchema: z.object({
      window: z.enum(['today', 'this_week', 'this_month']).optional(),
      mode: z.enum(['smart', 'cheapest', 'consolidated']).optional(),
    }),
  },
  {
    name: 'explain-rec',
    description:
      "Explain a single recommendation in detail. Returns every field: current vendor + price, suggested vendor + price, shipping, taxes/fees, landed cost, annual savings, urgency, days until stockout, kind (exact match / equivalent / pack size), and the engine's `why` reasoning. ALWAYS call list-active-recs or biggest-opportunity first to ground the recId — never fabricate UUIDs. Includes the source listing link (source_url) and last-verified date.",
    kind: 'read',
    inputSchema: z.object({ recId: uuid }),
  },
  {
    name: 'biggest-opportunity',
    description:
      'Surface the top savings opportunities right now. Use for "what\'s our biggest savings opportunity?" or "where can we save the most?" Returns top N recs by estimated annual savings (default 3, max 20). Optional mode overrides the sort for this query only. Results are deduplicated to one card per product, matching the Buy tab.',
    kind: 'read',
    inputSchema: z.object({
      limit: z.number().int().min(1).max(20).optional(),
      mode: z.enum(['smart', 'cheapest', 'consolidated']).optional(),
    }),
  },
  {
    name: 'review-invoice',
    description:
      'Review a parsed invoice before confirming. Returns the invoice header plus each parsed line classified as matched (resolves to an existing inventory_item by display_name) or unrecognized (no match OR ambiguous — multiple items match). Call this whenever the user mentions an invoice. If ocrStatus is not "complete," tell the user the OCR isn\'t finished yet and to try again shortly. After reviewing matched lines with the user, propose confirm-invoice to write the inventory deltas.',
    kind: 'read',
    inputSchema: z.object({ invoiceId: uuid }),
  },

  {
    name: 'list-vendors',
    description:
      "List all vendors in the org's vendor list. Returns id, name, tier (1=national, 2=regional/specialist, 3=marketplace, null=unclassified), website, and verifyBeforeOrdering flag. Call this before remove-vendor to resolve a vendor name to its id.",
    kind: 'read',
    inputSchema: z.object({}),
  },

  {
    name: 'list-memories',
    description:
      'List the standing notes this user asked you to remember (their saved preferences). Returns id, content, and when each was saved. Call it when the user asks what you remember/know about them, and ALWAYS before forget to ground the memoryId.',
    kind: 'read',
    inputSchema: z.object({}),
  },
  // ── registry reads (lib/chat/actions) — the reads that ground actions ──────
  ...readTools(),

  // ── writes ───────────────────────────────────────────────────────────────
  // chat.memory is seeded for EVERY role (migration 20260717120000): memories
  // are the caller's own private notes (RLS pins rows to their user id), so
  // staff manage theirs too — the key exists for the write-gating convention,
  // not to restrict anyone by default.
  {
    name: 'remember',
    capability: 'chat.memory',
    description:
      'Save a standing note about this user\'s preferences or workspace so you can honor it in every future chat. Use when the user says "remember…", "from now on…", "always/never…", or states a durable preference worth keeping (you may offer to remember those). One short note per call, self-contained and specific (e.g. "Snack deliveries always go in the Pantry"). NOT for live inventory facts — those come from the search tools.',
    kind: 'write',
    inputSchema: z.object({
      content: z
        .string()
        .min(1)
        .max(500)
        .describe(
          'The note, phrased as a standalone fact/preference that will make sense in a future chat with no other context.',
        ),
    }),
  },
  {
    name: 'forget',
    capability: 'chat.memory',
    description:
      "Delete one of this user's standing notes. Requires the note's memoryId — call list-memories first to ground it.",
    kind: 'write',
    inputSchema: z.object({ memoryId: uuid }),
  },
  {
    name: 'add-inventory',
    description:
      'Add inventory items from a parsed list. Do NOT ask which room first — call this tool right away and pass `room` ONLY if the user already named one. The card collects the room with tap-to-pick chips, so an omitted or unrecognized room costs the user one tap instead of a whole round trip. Each item: {name, quantity, unit?, category?, identifier?}. The server resolves each item to a canonical SKU, auto-creating one on a catalog miss so the add does not fail. Preserve the exact unit the user stated (e.g. box, case, pack, carton, bottle, roll) in singular form. Set `category` to the single best-fit category for the item. If `identifier` is provided (NDC / UPC / GTIN / EAN / MPN), it takes precedence over the name.',
    kind: 'write',
    capability: 'inventory.create',
    inputSchema: z.object({
      room: z
        .string()
        .optional()
        .describe(
          'ONLY if the user already named the room, exactly as they said it (e.g. "Pantry"); use the "Room (Building)" form when two buildings share a name. OMIT this when they have not — the card asks with room chips. A name that does not match is not an error either: it falls through to those same chips.',
        ),
      items: z
        .array(
          z.object({
            name: z.string().min(1),
            quantity: z
              .number()
              .int()
              .min(0)
              .describe(
                'A whole number (no decimals). If the user gives a fractional or vague amount ("a case and a half", "a couple"), round to the nearest sensible whole number — decimals are rejected.',
              ),
            unit: z
              .string()
              .optional()
              .describe(
                'The exact unit the user stated, singular: box, case, pack, carton, bottle, roll, bag, can, each. Do NOT normalize (keep "boxes" → "box", never collapse to "each"). Omit only if the user gave no unit.',
              ),
            category: z
              .string()
              .optional()
              .describe(
                "The single best-fit inventory category for this item, chosen from the org vertical's category list given in the system prompt.",
              ),
            identifier: z
              .object({
                kind: z.enum(['ndc', 'upc', 'gtin', 'ean', 'mpn']),
                value: z.string().min(1),
              })
              .optional(),
          }),
        )
        .min(1),
    }),
  },
  {
    name: 'adjust-quantity',
    description:
      'Adjust the on-hand quantity of an existing item by a delta (positive or negative). Requires the inventory item UUID — call search-inventory (or list-low-stock) first to ground it. Careful with list-low-stock ids: on a "move" line the id is `fromItemId`, the room with the SURPLUS, not the room that is short.',
    kind: 'write',
    capability: 'inventory.adjust',
    inputSchema: z.object({
      itemId: uuid,
      delta: z.number().int(),
      reason: z.string().min(1).max(280),
    }),
  },
  {
    name: 'move-stock',
    description:
      'Move a quantity of ONE inventory item from its current room to another room — an internal transfer (the "move instead of buy" action). Use when rebalance-check returns a MOVE, or the user says "move 12 gloves from Storage to the Break Room". Ground itemId with search-inventory first (it returns the item and its current room) — never fabricate it. `toRoom` is the destination room name, fuzzy-matched against the org\'s rooms. Quantity is whole units and must not exceed the source room\'s on-hand. Confirm-first: the user approves the transfer on a card.',
    kind: 'write',
    capability: 'inventory.adjust',
    inputSchema: z.object({
      itemId: uuid,
      toRoom: z
        .string()
        .min(1)
        .describe(
          'The destination room, exactly as the user said it (e.g. "Break Room"). Use the "Room (Building)" form only if the name is ambiguous across buildings.',
        ),
      quantity: z
        .number()
        .int()
        .min(1)
        .describe('Whole units to move; must not exceed the on-hand in the source room.'),
    }),
  },
  {
    name: 'soft-remove-item',
    description:
      'Soft-remove an inventory item. The item is hidden from lists but recoverable for 30 days.',
    kind: 'write',
    capability: 'inventory.soft_remove',
    inputSchema: z.object({ itemId: uuid, reason: z.string().min(1).max(280) }),
  },
  {
    name: 'snooze-rec',
    description:
      'Snooze a vendor-switch recommendation until a specific ISO-8601 timestamp (must be in the future, max 90 days out).',
    kind: 'write',
    capability: 'recommendation.act',
    inputSchema: z.object({
      recId: uuid,
      until: z.string().refine(
        (s) => {
          const d = new Date(s);
          const now = new Date();
          const max = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);
          return !Number.isNaN(d.getTime()) && d > now && d <= max;
        },
        { message: 'until must be a future date within 90 days' },
      ),
    }),
  },
  {
    name: 'unsnooze-rec',
    description: 'Wake up a snoozed recommendation immediately, returning it to active status.',
    kind: 'write',
    capability: 'recommendation.act',
    inputSchema: z.object({ recId: uuid }),
  },
  {
    name: 'dismiss-rec',
    description: 'Dismiss a recommendation permanently. Optional note explains why.',
    kind: 'write',
    capability: 'recommendation.act',
    inputSchema: z.object({ recId: uuid, note: z.string().max(280).optional() }),
  },
  {
    name: 'accept-rec',
    description:
      'Accept a recommendation (commit to switching vendors). Optional note for record-keeping.',
    kind: 'write',
    capability: 'recommendation.act',
    inputSchema: z.object({ recId: uuid, note: z.string().max(280).optional() }),
  },
  {
    name: 'set-optimization-mode',
    description:
      "Set the org's default Buy-tab optimization mode. Smart = balance cost+speed; cheapest = lowest unit price; consolidated = fewest vendors per order.",
    kind: 'write',
    capability: 'settings.write',
    inputSchema: z.object({
      newMode: z.enum(['smart', 'cheapest', 'consolidated']),
    }),
  },
  {
    name: 'find-savings',
    description:
      'Run vendor price research to generate savings recommendations. Use for "find me savings", "find a cheaper vendor for X", "re-scan X", or "refresh the X recommendation". Omit itemId to scan the whole inventory (top items by spend, capped). To research ONE item, pass its itemId — ground it with search-inventory, or with list-active-recs when the user names a recommendation (each rec row carries its itemId). Never fabricate it. Single-item re-scans even if a recommendation already exists, so this is also the re-scan path. This runs live web research and may take a moment; it is owner/manager only.',
    kind: 'write',
    capability: 'recommendation.research',
    inputSchema: z.object({ itemId: uuid.optional() }),
  },
  {
    name: 'confirm-invoice',
    description:
      "Confirm an invoice review. Writes each line as an inventory delta (source=purchased, proof linked to the invoice) and marks the invoice review_status=approved. Call review-invoice FIRST to obtain inventory_item_ids — never fabricate them. Lines come from review-invoice's `matched` array (use ALL of them by default; drop any the user excludes; do not include unrecognized lines).",
    kind: 'write',
    capability: 'invoice.confirm',
    inputSchema: z.object({
      invoiceId: uuid,
      lines: z
        .array(
          z.object({
            inventoryItemId: uuid,
            quantity: z.number().int().positive(),
          }),
        )
        .min(1),
    }),
  },
  {
    name: 'add-vendor',
    description:
      "Add a vendor to the org's vendor list. Provide the name and optionally a website, tier (1=national distributor, 2=regional/specialist, 3=marketplace), and notes.",
    kind: 'write',
    capability: 'vendor.manage',
    inputSchema: z.object({
      name: z.string().min(1).max(120),
      website: z.string().url().optional(),
      tier: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
      notes: z.string().max(500).optional(),
    }),
  },
  {
    name: 'remove-vendor',
    description:
      "Remove a vendor from the org's vendor list by vendorId. Ask the user to confirm the vendor name before calling.",
    kind: 'write',
    capability: 'vendor.manage',
    inputSchema: z.object({
      vendorId: z.string().uuid(),
    }),
  },
  {
    name: 'edit-inventory',
    description:
      'Correct an inventory item\'s metadata: name, category, unit, target level, or primary vendor. Use when the user says "rename X to Y", "the reorder point should be 12 not 20", "set primary to Costco", etc. Quantity changes DO NOT go through this tool — use adjust-quantity (the inventory ledger needs every delta). primaryVendor is matched against the org\'s vendor universe; if the name doesn\'t resolve to exactly one vendor, the tool returns an error listing the candidates.',
    kind: 'write',
    capability: 'inventory.adjust',
    inputSchema: z.object({
      itemId: uuid,
      displayName: z.string().min(1).max(120).optional(),
      category: z.string().min(1).max(60).optional(),
      unit: z.string().min(1).max(32).optional(),
      reorderPoint: z.number().int().min(0).optional(),
      primaryVendor: z.string().min(1).max(120).optional(),
    }),
  },
  {
    // Name MUST equal the WriteProposal tool string ('file-intake') — the
    // confirm route resolves the proposal's capability via TOOLS_BY_NAME[tool],
    // so a divergent name would make every confirm 400 (Unknown proposal tool).
    name: 'file-intake',
    description:
      'Call this AFTER reading an attached file. Report what the document is (detected), its vendor/date/total and line items if it is an invoice or receipt, or detected items if it is a photo of stock. The user chooses which actions to apply — never create records directly.',
    kind: 'write',
    capability: 'invoice.confirm',
    inputSchema: fileIntakeInput,
  },

  // ── action-envelope writes (lib/chat/actions) ────────────────────────────
  // One card component renders every one of these, so a new action is a
  // registry entry, never a new proposal variant or a phone release.
  ...actionTools(),
];

export const TOOLS_BY_NAME: Record<string, ToolDescriptor> = Object.fromEntries(
  TOOLS.map((t) => [t.name, t]),
);

// Minimal Zod-to-JSON-Schema shim. We only need enough fidelity for Claude to
// understand argument names and types. Not a full Zod-to-JSON-Schema converter.
function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodTypeAny>;
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, inner] of Object.entries(shape)) {
      properties[key] = fieldToJsonSchema(inner);
      if (!(inner instanceof z.ZodOptional)) required.push(key);
    }
    return { type: 'object', properties, required };
  }
  return { type: 'object' };
}

// Zod v4 nests `format: 'uuid'` on each string check; v3 used `kind: 'uuid'`.
// Read both shapes defensively without typed casts to _def internals.
function isUuidString(s: z.ZodString): boolean {
  const def = s._def as unknown as { checks?: Record<string, unknown>[] };
  const checks = def.checks ?? [];
  return checks.some((c) => c.kind === 'uuid' || c.format === 'uuid');
}

// Surface a number's int/min/max constraints to Claude. Without this every
// number renders as a bare `{ type: 'number' }`, so the model has no signal that
// e.g. add-inventory's `quantity` must be a whole number — it sends "2.5 cases",
// Zod's `.int()` rejects it, and the user sees "invalid input".
//
// Zod v4 stores each check on `_zod.def` ({ check: 'greater_than', value, ...},
// `.int()` => { format: 'safeint' }); v3 used a flat { kind, value }. Read both
// shapes so this survives a zod major bump.
function numberToJsonSchema(n: z.ZodNumber): Record<string, unknown> {
  const def = n._def as unknown as { checks?: Record<string, unknown>[] };
  const checks = def.checks ?? [];
  let isInt = false;
  const out: Record<string, unknown> = {};
  for (const c of checks) {
    const cd = (c as { _zod?: { def?: Record<string, unknown> } })._zod?.def ?? c;
    const fmt = cd.format ?? c.format;
    if (fmt === 'safeint' || fmt === 'int' || fmt === 'integer' || c.kind === 'int') isInt = true;
    if ((cd.check === 'greater_than' || c.kind === 'min') && typeof cd.value === 'number') {
      out.minimum = cd.value;
    }
    if ((cd.check === 'less_than' || c.kind === 'max') && typeof cd.value === 'number') {
      out.maximum = cd.value;
    }
  }
  return { type: isInt ? 'integer' : 'number', ...out };
}

function fieldToJsonSchema(inner: z.ZodTypeAny): Record<string, unknown> {
  // Optional wrappers carry their own `.describe()`; capture it before unwrapping
  // so per-field guidance (e.g. "preserve the user's unit, singular") survives.
  const description = inner.description;
  const base = baseFieldToJsonSchema(inner);
  return description ? { ...base, description } : base;
}

function baseFieldToJsonSchema(inner: z.ZodTypeAny): Record<string, unknown> {
  if (inner instanceof z.ZodString) {
    if (isUuidString(inner)) return { type: 'string', format: 'uuid' };
    return { type: 'string' };
  }
  if (inner instanceof z.ZodNumber) return numberToJsonSchema(inner);
  if (inner instanceof z.ZodEnum) {
    // `.options` is the public API in zod v4.
    return { type: 'string', enum: inner.options };
  }
  if (inner instanceof z.ZodArray) {
    // `.element` is the public API in zod v4.
    return { type: 'array', items: fieldToJsonSchema(inner.element as z.ZodTypeAny) };
  }
  if (inner instanceof z.ZodObject) return zodToJsonSchema(inner);
  if (inner instanceof z.ZodOptional) {
    return fieldToJsonSchema(inner.unwrap() as z.ZodTypeAny);
  }
  // Unwrap `.nullable()` to the underlying type so nullable fields still carry
  // their type in the tool schema (otherwise they render as an untyped {} and
  // the model loses guidance — e.g. file-intake's total/unit_price/amount).
  if (inner instanceof z.ZodNullable) {
    return fieldToJsonSchema(inner.unwrap() as z.ZodTypeAny);
  }
  return {};
}

export const TOOLS_FOR_CLAUDE = TOOLS.map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: zodToJsonSchema(t.inputSchema),
}));
