/**
 * The action registry behind Argus's generic action envelope (`ActionProposal`).
 *
 * Every action added after the seventeen bespoke proposal variants lives here as
 * one `ActionDefinition`: a model-facing tool, a Zod schema for the payload the
 * card persists, a `build` that resolves names to ids with the user's RLS client
 * and returns the envelope (never writes), and a `confirm` that performs the
 * write through the same `lib/` engine the UI button calls and returns the
 * receipt sentence. Both clients render `display` with ONE card component and
 * never dispatch on `kind`, so an action added here needs no web or phone
 * release — that is the point of the envelope.
 *
 * Permission is declared on the tool: `adminOnly` maps to `canAdminister` and
 * `capability` to the existing capability list, and the turn loop's soft gate
 * and the confirm route's hard gate read the same declaration — so a role-gated
 * route and its Argus tool refuse exactly the same people. Spec:
 * docs/superpowers/specs/2026-09-11-argus-action-envelope-design.md.
 */
import type { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { ActionProposal } from '@procuremate/shared-types';
import type { SessionContext } from '@/lib/auth/session';
import type { ToolDescriptor } from '@/lib/chat/tools';
import type { ToolResult } from '@/lib/chat/types';
import { ToolError } from '@/lib/chat/sanitize';
import { teamInvite } from './team-invite';
import { listDeliveriesRead, receivingCheckIn } from './receiving-check-in';
import {
  addBuilding,
  listBuildingsRead,
  removeBuilding,
  renameBuilding,
  setBuildingAddress,
} from './buildings';
import { addRoom, listRoomsRead, removeRoom, renameRoom, roomQrLinkRead } from './rooms';
import { changeMemberRole, listTeamRead, removeMember, revokeInvitation } from './team';
import {
  approveRequest,
  buyInsteadOfRequest,
  createRequest,
  denyRequest,
  listOpenRequestsRead,
  markRequestSent,
} from './requests';
import {
  listRecentCountChangesRead,
  listRemovedItemsRead,
  restoreItem,
  undoCountChange,
} from './inventory-lifecycle';
import { findDuplicateItemsRead, mergeDuplicateItems } from './inventory-merge';
import { relocateItems, setItemTargetsAction } from './inventory-bulk';
import { recordUsageVolume, seedRecommendedTargets } from './par-targets';
import { editVendor } from './vendors-edit';
import { removeVendorPriceAction } from './vendor-price';
import { listCamerasRead, pauseCamera, removeCamera, resumeCamera } from './cameras';
import {
  dismissAllCameraReviews,
  dismissCameraReview,
  listCameraReviewsRead,
} from './camera-review';
import {
  acceptReorderThreshold,
  listApprovedOrdersRead,
  listReorderProposalsRead,
  markRecPurchased,
  rejectReorderThreshold,
} from './purchasing';
import { listRetailerConnectionsRead, placeOrder } from './ordering';
import { reportsOverviewRead } from './reports';
import { itemIntelligenceRead } from './item-intelligence';

export interface ActionContext {
  /** The user's RLS client — never service-role. */
  sb: SupabaseClient<Database>;
  session: SessionContext;
  /** Request origin, for links a write hands back (an invite's accept URL). */
  origin: string;
}

export interface ActionDefinition<Input = unknown, Payload = unknown> {
  /** Registry key, persisted on the proposal as `kind`. */
  kind: string;
  /** The model-facing tool; appended to TOOLS by `actionTools()`. */
  tool: {
    name: string;
    description: string;
    inputSchema: z.ZodType<Input>;
    adminOnly?: boolean;
    capability?: string;
  };
  /** Re-validates the stored payload at confirm — a stale or tampered row must not run. */
  payloadSchema: z.ZodType<Payload>;
  /** Resolves names to ids and stages the card. Never writes. */
  build(ctx: ActionContext, input: Input): Promise<ToolResult>;
  /** Performs the write through the existing engine; returns the receipt sentence. */
  confirm(ctx: ActionContext, payload: Payload): Promise<string>;
}

/**
 * A read that grounds actions, registered beside them so the dispatcher's
 * switch stops growing by one case per surface. Runs inline with the user's
 * RLS client and returns what the model sees plus a count for the read trace.
 */
export interface ReadDefinition<Input = unknown> {
  tool: {
    name: string;
    description: string;
    inputSchema: z.ZodType<Input>;
    adminOnly?: boolean;
  };
  run(ctx: ActionContext, input: Input): Promise<{ data: unknown; resultCount: number }>;
}

export const ACTIONS: ActionDefinition[] = [
  // Phase 0 — the two proof actions.
  teamInvite,
  receivingCheckIn,
  // Phase 1 — daily operations.
  addBuilding,
  renameBuilding,
  removeBuilding,
  setBuildingAddress,
  addRoom,
  renameRoom,
  removeRoom,
  changeMemberRole,
  removeMember,
  revokeInvitation,
  createRequest,
  approveRequest,
  denyRequest,
  markRequestSent,
  buyInsteadOfRequest,
  // Phase 2 — inventory depth.
  restoreItem,
  undoCountChange,
  mergeDuplicateItems,
  relocateItems,
  setItemTargetsAction,
  seedRecommendedTargets,
  recordUsageVolume,
  editVendor,
  removeVendorPriceAction,
  // Phase 3 — cameras and review. The DISCARD half only: nothing here applies a
  // detection, because the evidence a reviewer judges is a photo and a card
  // carries text.
  pauseCamera,
  resumeCamera,
  removeCamera,
  dismissCameraReview,
  dismissAllCameraReviews,
  // Phase 4 — purchasing without spending: recording a purchase, deciding a
  // suggested target level.
  markRecPurchased,
  acceptReorderThreshold,
  rejectReorderThreshold,
  // Phase 6 (2026-09-22) — the spending half, on Zinc. One product per card,
  // placed through the same seam as the cart only after the person confirms.
  placeOrder,
];
export const READS: ReadDefinition[] = [
  listDeliveriesRead,
  listBuildingsRead,
  listRoomsRead,
  roomQrLinkRead,
  listTeamRead,
  listOpenRequestsRead,
  listRemovedItemsRead,
  listRecentCountChangesRead,
  findDuplicateItemsRead,
  listCamerasRead,
  listCameraReviewsRead,
  listApprovedOrdersRead,
  listReorderProposalsRead,
  listRetailerConnectionsRead,
  // Phase 5 — reports. Settings writes are not here: see CLAUDE.md for why.
  reportsOverviewRead,
  itemIntelligenceRead,
];

export const ACTIONS_BY_KIND: Record<string, ActionDefinition> = Object.fromEntries(
  ACTIONS.map((action) => [action.kind, action]),
);

/** The registries as tool descriptors, so the loop, the prompt, and the registry tests see them. */
export function actionTools(): ToolDescriptor[] {
  return ACTIONS.map(({ tool }) => ({ kind: 'write', ...tool }));
}
export function readTools(): ToolDescriptor[] {
  return READS.map(({ tool }) => ({ kind: 'read', ...tool }));
}

/** Run a registered read; the input is parsed here for the same reason as buildAction. */
export async function runRead(
  def: ReadDefinition,
  ctx: ActionContext,
  input: unknown,
): Promise<ToolResult> {
  const parsed = def.tool.inputSchema.safeParse(input);
  if (!parsed.success) {
    throw new ToolError(
      'invalid input',
      parsed.error.issues
        .map((iss) => `${iss.path.join('.') || 'input'}: ${iss.message}`)
        .join('; '),
    );
  }
  return { kind: 'read', ...(await def.run(ctx, parsed.data)) };
}

/**
 * Stage an action. The input is parsed here rather than trusted from the
 * caller, so the registry entry — typed `unknown` in the array — always hands
 * its builder the shape it declared.
 */
export async function buildAction(
  def: ActionDefinition,
  ctx: ActionContext,
  input: unknown,
): Promise<ToolResult> {
  const parsed = def.tool.inputSchema.safeParse(input);
  if (!parsed.success) {
    throw new ToolError(
      'invalid input',
      parsed.error.issues
        .map((iss) => `${iss.path.join('.') || 'input'}: ${iss.message}`)
        .join('; '),
    );
  }
  return def.build(ctx, parsed.data);
}

/**
 * Perform a confirmed action. The persisted payload is re-validated against the
 * action's own schema first: a tampered row, or one staged before the action's
 * schema changed, fails here — before any write — with a sentence the failed
 * receipt can show.
 */
export async function confirmAction(
  def: ActionDefinition,
  ctx: ActionContext,
  proposal: ActionProposal,
): Promise<string> {
  const parsed = def.payloadSchema.safeParse(proposal.payload);
  if (!parsed.success) {
    throw new ToolError(
      'invalid input',
      'that card no longer matches its action — ask for it again',
    );
  }
  return def.confirm(ctx, parsed.data);
}
