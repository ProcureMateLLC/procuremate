/**
 * The Argus tools for supply requests — satellites asking the hub for stock
 * (PM-341). `list-open-requests` is the read that grounds every one of them;
 * the writes are the buttons on the Requests page: the ask (`create-request`),
 * the hub's decision (`approve-request`, `deny-request`,
 * `buy-instead-of-request`) and the pick list's `mark-request-sent`. Each
 * confirm calls the same lib/requests command its route does, so the RPC's
 * status re-check under lock — not this file — is what stops a double
 * decision. The RPC does not check coverage, though: approving is held here to
 * the hub run's cover-it-or-buy-it verdict, the one the Requests page and the
 * handheld show Approve from. No role gate anywhere: the routes have none
 * (staff decide by design; the RPC scopes by home building), so neither do
 * these tools.
 */
import { z } from 'zod';
import { listBuildings, type BuildingRow } from '@/lib/locations/building-reads';
import type { HubRunRequestLine, RequestStatus } from '@/lib/requests/hub-run';
import { loadHubRun, type HubRunViewer } from '@/lib/requests/hub-run-load';
import { loadRequestCatalog } from '@/lib/requests/compose-load';
import type { UsualItem } from '@/lib/requests/usuals';
import { loadOpenRequests, type OpenRequest } from '@/lib/requests/open-list-load';
import {
  approveRequests,
  buyInsteadOfRequest as buyInsteadOfRequestCommand,
  denyRequest as denyRequestCommand,
  sendRequests,
} from '@/lib/requests/commands';
import { loadMobileRequestViewer } from '@/lib/mobile/requests-load';
import {
  createRequests,
  RequestCreateError,
  requestCreateBodySchema,
  type RequestCreateInput,
} from '@/lib/requests/create-command';
import { ToolError } from '@/lib/chat/sanitize';
import type { ActionContext, ActionDefinition, ReadDefinition } from './index';
import { refusalToToolError } from './refusal';

/** Whose inbox this is: a home building narrows it, exactly as on the Requests page (PM-363). */
/** The caller as the request loaders see them — the same read the handheld uses. */
function loadViewer(ctx: ActionContext): Promise<HubRunViewer> {
  return loadMobileRequestViewer(ctx.sb, ctx.session.organizationId, ctx.session.userId);
}

/** The org's hub building, null when none is designated — it fulfils asks and never makes one. */
async function loadHubLocationId(ctx: ActionContext): Promise<string | null> {
  const { data, error } = await ctx.sb
    .from('organizations')
    .select('hub_location_id')
    .eq('id', ctx.session.organizationId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data?.hub_location_id ?? null;
}

/**
 * The hub run's line for each ask waiting on a decision, by request id — the
 * same lines the Requests page and the handheld render Approve from.
 */
async function loadHubRunLines(
  ctx: ActionContext,
  viewer: HubRunViewer,
): Promise<Map<string, HubRunRequestLine>> {
  const { groups } = await loadHubRun(ctx.sb, ctx.session.organizationId, viewer);
  return new Map(groups.flatMap((g) => g.lines).map((line) => [line.requestId, line]));
}

/** An ask the run has no line for can't be approved — the handheld reads it the same way. */
function coverage(line: HubRunRequestLine | undefined) {
  return { hubAvailable: line?.hubAvailable ?? 0, approvable: line?.approvable ?? false };
}

const openStatus = z.enum(['requested', 'approved', 'in_transit']);

const listInput = z.object({
  status: openStatus.optional().describe('Only requests in this state; omit for every open one.'),
});

export const listOpenRequestsRead: ReadDefinition<z.infer<typeof listInput>> = {
  tool: {
    name: 'list-open-requests',
    description:
      "The open supply requests — satellites asking the hub for stock — newest first (up to 100), narrowed to this user's inbox exactly as the Requests page shows it (an ask addressed to them by name can still be one that another building decides): id, itemName, quantity, canonicalItemId (null for a freeform ask — a new item nobody stocks), requestedBy, roomName, buildingName, status, createdAt, and on a 'requested' ask hubAvailable (what the hub can give it now) and approvable (true only when that covers the whole quantity). Grounds every request action; pass the id it returns. Status decides what is allowed: 'requested' is waiting on the hub (approve-request only when approvable; otherwise buy-instead-of-request for a catalog item, or deny-request); 'approved' is packed but not yet sent (mark-request-sent); 'in_transit' is on its way and only the asker can confirm arrival. Filter by status to answer \"what's waiting on me\" or \"what's on its way\".",
    inputSchema: listInput,
  },
  async run(ctx, { status }) {
    const viewer = await loadViewer(ctx);
    // The status goes into the read, so its cap falls after the filter. The
    // hub run is read only when an ask waiting on a decision can be listed.
    const [{ requests }, lines] = await Promise.all([
      loadOpenRequests(ctx.sb, ctx.session.organizationId, viewer, status),
      status === undefined || status === 'requested' ? loadHubRunLines(ctx, viewer) : null,
    ]);
    const data = {
      requests: requests.map((r) =>
        r.status === 'requested' ? { ...r, ...coverage(lines?.get(r.id)) } : r,
      ),
    };
    return { data, resultCount: data.requests.length };
  },
};

const createInput = z.object({
  items: z
    .array(
      z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe(
            'The item as the user named it: a catalog product by its exact name, or anything else as a new item.',
          ),
        quantity: z.number().int().min(1).max(100_000).describe('Whole units wanted.'),
      }),
    )
    .min(1)
    .max(50),
  building: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "The building asking, by name (list-buildings). Omit for the user's home building, or the only building there is.",
    ),
  note: z.string().trim().max(500).optional().describe('A note for the hub — why, or by when.'),
});

/** The building the ask is for: the one named, else the caller's own, else the only one there is. */
function resolveBuilding(
  buildings: BuildingRow[],
  name: string | undefined,
  homeLocationId: string | null,
): BuildingRow {
  if (buildings.length === 0) {
    throw new ToolError('not found', 'there are no buildings yet — add one first');
  }
  const names = buildings.map((b) => b.name).join(', ');
  if (name !== undefined) {
    const needle = name.toLowerCase();
    const match = buildings.find((b) => b.name.toLowerCase() === needle);
    if (!match) {
      throw new ToolError('not found', `no building named "${name}" — the buildings are: ${names}`);
    }
    return match;
  }
  const home = homeLocationId ? buildings.find((b) => b.id === homeLocationId) : undefined;
  if (home) return home;
  const only = buildings.length === 1 ? buildings[0] : undefined;
  if (only) return only;
  throw new ToolError('invalid input', `which building is this for? The buildings are: ${names}`);
}

/**
 * A named item as the compose sheet sends it: the catalog product whose name
 * matches exactly, ignoring case, or else a new item by the name given
 * (PM-366). Never a partial match — "Gloves" is not "Nitrile Gloves" — and
 * never a guess between two products that share a name.
 */
function resolveLine(
  catalog: UsualItem[],
  { name, quantity }: { name: string; quantity: number },
): { productKey?: string; productName: string; quantity: number } {
  const needle = name.toLowerCase();
  const matches = catalog.filter((c) => c.productName.trim().toLowerCase() === needle);
  if (matches.length > 1) {
    throw new ToolError(
      'invalid input',
      `more than one catalog product is named "${name}" — pick the right one on the Requests page, or merge the duplicates first`,
    );
  }
  const [match] = matches;
  return match
    ? { productKey: match.productKey, productName: match.productName, quantity }
    : { productName: name, quantity };
}

export const createRequest: ActionDefinition<z.infer<typeof createInput>, RequestCreateInput> = {
  kind: 'request.create',
  tool: {
    name: 'create-request',
    description:
      "Ask the hub for stock on behalf of a building: one or more items by name with whole quantities, the building by name (list-buildings; omit for the user's home building or the only one), and an optional note. A name that matches a catalog product exactly (ignoring case — use the name search-inventory shows) is asked for as that product, so the hub can send it from stock; any other name goes as a New item the hub decides on. Does NOT move stock or buy anything; the hub approves and the asker confirms arrival later. Stages a card the user confirms.",
    inputSchema: createInput,
  },
  // The route's own body schema, so a stale card is re-checked against exactly
  // what createRequests accepts.
  payloadSchema: requestCreateBodySchema,

  async build(ctx, { items, building, note }) {
    const [buildings, viewer, hubLocationId, catalog] = await Promise.all([
      listBuildings(ctx.sb, ctx.session.organizationId),
      loadViewer(ctx),
      loadHubLocationId(ctx),
      loadRequestCatalog(ctx.sb, ctx.session.organizationId),
    ]);
    const target = resolveBuilding(buildings, building, viewer.homeLocationId);
    // createRequests' own two refusals, raised here with the reason so the
    // model hears it in its turn instead of staging a card that cannot succeed.
    // The home rule first: it names the one building a satellite can ask for.
    if (viewer.homeLocationId !== null && target.id !== viewer.homeLocationId) {
      const home = buildings.find((b) => b.id === viewer.homeLocationId);
      throw new ToolError(
        'invalid input',
        `you can only request for your own building${home ? `, ${home.name}` : ''}`,
      );
    }
    if (hubLocationId !== null && target.id === hubLocationId) {
      throw new ToolError(
        'invalid input',
        `${target.name} is the hub — it fulfils requests, it does not ask for stock`,
      );
    }
    const lines = items.map((item) => resolveLine(catalog, item));
    const payload = requestCreateBodySchema.safeParse({
      fromLocationId: target.id,
      items: lines,
      ...(note ? { note } : {}),
    });
    // A duplicate line is refused here, in the model's turn with the reason,
    // rather than on confirm where it would only read "no longer matches".
    if (!payload.success) {
      throw new ToolError(
        'invalid input',
        payload.error.issues
          .map((iss) => `${iss.path.join('.') || 'input'}: ${iss.message}`)
          .join('; '),
      );
    }
    const n = items.length;
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'request.create',
        display: {
          title: `Request ${n} item${n === 1 ? '' : 's'} for ${target.name}`,
          rows: [
            // A new item is flagged as the hub's inbox flags it.
            ...lines.map(({ productKey, productName, quantity }) => ({
              label: productName,
              value: productKey ? String(quantity) : `${quantity} · New item`,
            })),
            ...(note ? [{ label: 'Note', value: note }] : []),
          ],
          consequence: 'The hub is notified and decides.',
        },
        payload: payload.data,
      },
    };
  },

  async confirm(ctx, payload) {
    // The building's name is read fresh, org-scoped, rather than carried in the
    // payload: the receipt then names it as it is now, and a building that is
    // not this org's stops here, before any write.
    const { data, error } = await ctx.sb
      .from('locations')
      .select('name')
      .eq('organization_id', ctx.session.organizationId)
      .eq('id', payload.fromLocationId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) throw new ToolError('not found', 'that building is no longer here');

    let receipt;
    try {
      receipt = await createRequests(ctx.session, payload);
    } catch (err) {
      // "You can only request for your own building", "None of those could be
      // requested…" — the route's 4xx sentences, relayed so the receipt says why.
      if (err instanceof RequestCreateError) throw new ToolError('invalid input', err.message);
      throw err;
    }
    const n = receipt.requested;
    const sentence = `✓ Requested ${n} item${n === 1 ? '' : 's'} for ${data.name}.`;
    if (receipt.skipped.length === 0) return sentence;
    const skipped = receipt.skipped
      .map((s) => `${s.productName ?? 'an item'} (${s.reason})`)
      .join(', ');
    return `${sentence} Skipped: ${skipped}.`;
  },
};

const byId = z.object({
  requestId: z.string().uuid().describe('The request id from list-open-requests.'),
});
type ById = z.infer<typeof byId>;

const NOT_OPEN = 'that request is not open — list-open-requests shows the ones that are';

/**
 * The open request a card is about, as the viewer's inbox sees it — the same
 * read the model grounded the id with. A request that is not open (decided,
 * cancelled, or in another building's inbox) is refused with a sentence, at
 * build and again at confirm before any write, so a stale card never reaches
 * the RPC.
 */
async function groundOpenRequest(ctx: ActionContext, requestId: string): Promise<OpenRequest> {
  const viewer = await loadViewer(ctx);
  const { requests } = await loadOpenRequests(ctx.sb, ctx.session.organizationId, viewer);
  const request = requests.find((r) => r.id === requestId);
  if (!request) throw new ToolError('not found', NOT_OPEN);
  return request;
}

/**
 * A decision RPC's refusal as a receipt sentence. Its `not found: request` is a
 * bare noun (the routes render it "Request not found"), and it means the row
 * left the inbox between the re-read and the lock — so it gets the grounding
 * sentence; every other prefix already carries a sentence of its own.
 */
function decisionRefusal(err: unknown): unknown {
  if (err instanceof Error && /^not found:/i.test(err.message)) {
    return new ToolError('not found', NOT_OPEN);
  }
  return refusalToToolError(err);
}

const STATUS_LABEL: Record<RequestStatus, string> = {
  requested: 'still waiting for a decision',
  approved: 'already approved',
  in_transit: 'already on its way',
};

/** Refuse at build, in plain words, what the RPC would refuse under its lock. */
function requireStatus(request: OpenRequest, expected: RequestStatus, verb: string): void {
  if (request.status === expected) return;
  const hint = request.status === 'requested' ? ' until it is approved' : '';
  throw new ToolError(
    'invalid input',
    `that request is ${STATUS_LABEL[request.status]} and can't be ${verb}${hint}`,
  );
}

function requestRows(r: OpenRequest): { label: string; value: string }[] {
  return [
    { label: 'Item', value: r.itemName },
    { label: 'Quantity', value: String(r.quantity) },
    { label: 'Requested by', value: r.requestedBy },
    { label: 'Room', value: `${r.roomName} · ${r.buildingName}` },
  ];
}

const NO_STOCK_MOVES = 'No stock moves yet — counts settle when the asker confirms arrival.';

/**
 * Cover it or buy it; never part-fill. Refuse, at build and again at confirm,
 * the ask the Requests page and the handheld show no Approve on — the hub run
 * says the hub can't send all of it — naming the action they offer instead.
 */
async function requireApprovable(ctx: ActionContext, r: OpenRequest): Promise<void> {
  const lines = await loadHubRunLines(ctx, await loadViewer(ctx));
  const { hubAvailable, approvable } = coverage(lines.get(r.id));
  if (approvable) return;
  if (r.canonicalItemId === null) {
    throw new ToolError(
      'invalid input',
      `${r.itemName} is a new item the hub doesn't stock, so there is nothing to approve and send — deny the request with a reason instead`,
    );
  }
  throw new ToolError(
    'invalid input',
    `the hub has ${hubAvailable} of the ${r.quantity} ${r.itemName} asked for, and an ask it can't cover in full can't be approved — use buy-instead-of-request instead`,
  );
}

export const approveRequest: ActionDefinition<ById, ById> = {
  kind: 'request.approve',
  tool: {
    name: 'approve-request',
    description:
      "Approve an open supply request by id — ground the id with list-open-requests first; only a request whose status is 'requested' AND that list-open-requests marks approvable (the hub has the whole quantity) can be approved. An ask the hub can't cover in full is never part-approved: use buy-instead-of-request for a catalog item, or deny-request. Approving moves NO stock: it tells the asker yes, and counts settle when they confirm arrival. Stages a card the user confirms.",
    inputSchema: byId,
  },
  payloadSchema: byId,

  async build(ctx, { requestId }) {
    const r = await groundOpenRequest(ctx, requestId);
    requireStatus(r, 'requested', 'approved again');
    await requireApprovable(ctx, r);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'request.approve',
        display: {
          title: `Approve ${r.itemName} × ${r.quantity} for ${r.roomName}`,
          rows: requestRows(r),
          consequence: NO_STOCK_MOVES,
        },
        payload: { requestId },
      },
    };
  },

  async confirm(ctx, { requestId }) {
    const r = await groundOpenRequest(ctx, requestId);
    // The status first: an ask decided since the card has no hub-run line, and
    // must not read as one the hub can't cover.
    requireStatus(r, 'requested', 'approved again');
    await requireApprovable(ctx, r);
    try {
      await approveRequests(ctx.sb, ctx.session, [requestId]);
    } catch (err) {
      // With one id the command throws on failure, carrying the RPC's refusal
      // (`invalid: request is not open (approved)`) as its message.
      throw decisionRefusal(err);
    }
    return `✓ Approved ${r.itemName} × ${r.quantity} for ${r.roomName}.`;
  },
};

const denyInput = byId.extend({
  // The deny route's own rule: a bare "no" sends people back to WhatsApp to ask why.
  reason: z.string().trim().min(1).max(500).describe('Why — the asker sees it.'),
});
type DenyInput = z.infer<typeof denyInput>;

export const denyRequest: ActionDefinition<DenyInput, DenyInput> = {
  kind: 'request.deny',
  tool: {
    name: 'deny-request',
    description:
      "Deny an open supply request by id, with a reason the asker will see — ground the id with list-open-requests first; only a request whose status is 'requested' can be denied. When the hub simply can't cover a catalog item, use buy-instead-of-request instead. Stages a card the user confirms.",
    inputSchema: denyInput,
  },
  payloadSchema: denyInput,

  async build(ctx, { requestId, reason }) {
    const r = await groundOpenRequest(ctx, requestId);
    requireStatus(r, 'requested', 'denied');
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'request.deny',
        display: {
          title: `Deny ${r.itemName} × ${r.quantity} for ${r.roomName}`,
          rows: [...requestRows(r), { label: 'Reason', value: reason }],
          consequence: 'The asker is told, with the reason.',
        },
        payload: { requestId, reason },
      },
    };
  },

  async confirm(ctx, { requestId, reason }) {
    const r = await groundOpenRequest(ctx, requestId);
    try {
      await denyRequestCommand(ctx.sb, ctx.session, { requestId, reason });
    } catch (err) {
      throw decisionRefusal(err);
    }
    return `✓ Denied ${r.itemName} × ${r.quantity}.`;
  },
};

export const markRequestSent: ActionDefinition<ById, ById> = {
  kind: 'request.mark-sent',
  tool: {
    name: 'mark-request-sent',
    description:
      "Mark an approved supply request as sent — on its way to the asker — by id. Ground the id with list-open-requests first; only a request whose status is 'approved' qualifies (approve it first otherwise). Moves NO stock: counts settle when the asker confirms arrival. Stages a card the user confirms.",
    inputSchema: byId,
  },
  payloadSchema: byId,

  async build(ctx, { requestId }) {
    const r = await groundOpenRequest(ctx, requestId);
    requireStatus(r, 'approved', 'marked sent');
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'request.mark-sent',
        display: {
          title: `Mark ${r.itemName} × ${r.quantity} sent to ${r.roomName}`,
          rows: requestRows(r),
          consequence: NO_STOCK_MOVES,
        },
        payload: { requestId },
      },
    };
  },

  async confirm(ctx, { requestId }) {
    const r = await groundOpenRequest(ctx, requestId);
    try {
      await sendRequests(ctx.sb, ctx.session, [requestId]);
    } catch (err) {
      throw decisionRefusal(err);
    }
    return `✓ Marked ${r.itemName} × ${r.quantity} as sent to ${r.roomName}.`;
  },
};

const buyInsteadPayload = z.object({
  requestId: z.string().uuid(),
  canonicalItemId: z.string().uuid(),
  quantity: z.number().int().min(1).max(1_000_000),
});

// Verbatim from app/api/requests/buy-instead/route.ts: the denial reason the
// asker reads, and the audit fields that mark the closure as a buy.

export const buyInsteadOfRequest: ActionDefinition<ById, z.infer<typeof buyInsteadPayload>> = {
  kind: 'request.buy-instead',
  tool: {
    name: 'buy-instead-of-request',
    description:
      "Close an open supply request the hub can't cover by buying instead, by id. Ground the id with list-open-requests first; only a request whose status is 'requested' AND has a canonicalItemId qualifies — a freeform ask has nothing to put on the Buy board, so deny it with a reason instead. Denies the request with that reason; the buy then appears on the Buy board from the reorder engine. Does NOT place an order. Stages a card the user confirms.",
    inputSchema: byId,
  },
  payloadSchema: buyInsteadPayload,

  async build(ctx, { requestId }) {
    const r = await groundOpenRequest(ctx, requestId);
    requireStatus(r, 'requested', 'bought instead');
    if (r.canonicalItemId === null) {
      throw new ToolError(
        'invalid input',
        `${r.itemName} is not a catalog item, so there is nothing to put on the Buy board — deny the request with a reason instead`,
      );
    }
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'request.buy-instead',
        display: {
          title: `Buy ${r.itemName} × ${r.quantity} instead`,
          rows: requestRows(r),
          consequence: 'Denies the request; the buy shows up on the Buy board instead.',
        },
        payload: { requestId, canonicalItemId: r.canonicalItemId, quantity: r.quantity },
      },
    };
  },

  async confirm(ctx, { requestId, canonicalItemId, quantity }) {
    const r = await groundOpenRequest(ctx, requestId);
    try {
      await buyInsteadOfRequestCommand(ctx.sb, ctx.session, {
        requestId,
        canonicalItemId,
        quantity,
      });
    } catch (err) {
      throw decisionRefusal(err);
    }
    return `✓ Marked ${r.itemName} × ${r.quantity} to buy instead.`;
  },
};
