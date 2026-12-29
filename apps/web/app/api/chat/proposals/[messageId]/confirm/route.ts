// POST /api/chat/proposals/[messageId]/confirm
//
// Materializes a proposal carried on a previously-persisted assistant
// `chat_messages` row. Three defenses run before the RPC dispatches:
//   1) ownership/scope — the message must belong to the caller's org
//   2) idempotency — a prior receipt with proposalRef === messageId blocks reuse
//   3) hard capability re-check — independent of the soft check inside the loop
// Errors from the underlying RPC are sanitized into a small set of categories
// and persisted as a failed receipt so the chat thread stays consistent. The
// raw error is logged server-side; only the category is sent to the client.
import { after, type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { proposalRequiresProcurementAccess } from '@/lib/chat/tools/procurement-access';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { fail, fromError, ok, failInternal } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireCompatibleMobileApiVersion } from '@/lib/mobile/version';
import { getRequestOrigin } from '@/lib/url/origin';
import { getChatCapabilities } from '@/lib/chat/capabilities';
import { TOOLS_BY_NAME } from '@/lib/chat/tools';
import { ACTIONS_BY_KIND, confirmAction, type ActionDefinition } from '@/lib/chat/actions';
import {
  confirmAddInventory,
  confirmAdjustQuantity,
  confirmMoveStock,
  confirmSoftRemoveItem,
  confirmSnoozeRec,
  confirmUnsnoozeRec,
  confirmDismissRec,
  confirmAcceptRec,
  confirmSetOptimizationMode,
  confirmConfirmInvoice,
  confirmAddVendor,
  confirmRemoveVendor,
  confirmEditInventory,
  confirmFindSavings,
  findSavingsReceipt,
  resolveConfirmedRoom,
} from '@/lib/chat/tools/writes';
import { confirmRemember, confirmForget } from '@/lib/chat/tools/memories';
import { requiredFileIntakeCapabilities } from '@/lib/chat/file-actions';
import { applyProposalEdits } from '@/lib/chat/proposal-edits';
import { sanitizeToolError, writeFailureMessage } from '@/lib/chat/sanitize';
import { growVendorFromInvoice } from '@/lib/vendor-universe/auto-grow';
import { ingestInvoiceLinePrices } from '@/lib/inventory/ingest-invoice-prices';
import { logger } from '@/lib/logger';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';
import type { ChatMessagePayload, WriteProposal } from '@/lib/chat/types';

export const dynamic = 'force-dynamic';
// find-savings runs several Claude + web-search calls; give the route the same
// headroom as POST /api/buy/research. Harmless for the other (fast) confirms.
export const maxDuration = 300;

const paramsSchema = z.object({ messageId: z.string().uuid() });

function isTurnPayload(p: ChatMessagePayload): p is { kind: 'turn'; proposal?: WriteProposal } {
  return p?.kind === 'turn';
}

function humanReceipt(proposal: WriteProposal): string {
  switch (proposal.tool) {
    case 'add-inventory':
      return `✓ Added ${proposal.items.length} item${proposal.items.length === 1 ? '' : 's'} to inventory.`;
    case 'adjust-quantity':
      return `✓ Adjusted ${proposal.itemName} by ${proposal.delta > 0 ? '+' : ''}${proposal.delta}.`;
    case 'move-stock':
      return `✓ Moved ${proposal.quantity} ${proposal.itemName} from ${proposal.fromRoomName} to ${proposal.toRoomName}.`;
    case 'soft-remove-item':
      return `✓ Removed ${proposal.itemName}.`;
    case 'snooze-rec':
      // ISO date, not toLocaleDateString: the server runs in UTC, so a locale
      // render was off by one for US evenings and depended on the host locale.
      return `✓ Snoozed ${proposal.humanLabel} until ${new Date(proposal.until).toISOString().slice(0, 10)}.`;
    case 'unsnooze-rec':
      return `✓ Woke up ${proposal.humanLabel}.`;
    case 'dismiss-rec':
      return `✓ Dismissed ${proposal.humanLabel}.`;
    case 'accept-rec':
      return `✓ Accepted ${proposal.humanLabel}.`;
    case 'set-optimization-mode':
      return `✓ Optimization mode set to ${proposal.newMode}.`;
    case 'confirm-invoice':
      return `✓ Confirmed ${proposal.lines.length} line${proposal.lines.length === 1 ? '' : 's'} from ${proposal.vendorName} — inventory updated.`;
    case 'add-vendor':
      return `✓ Added ${proposal.name} to your vendor list.`;
    case 'remove-vendor':
      return `✓ Removed ${proposal.vendorName} from your vendor list.`;
    case 'edit-inventory':
      return `✓ Updated ${proposal.itemName}.`;
    case 'find-savings':
      // Receipt is built from the run result via findSavingsReceipt; this is a
      // never-used fallback that keeps the switch exhaustive.
      return '✓ Savings research complete.';
    case 'file-intake':
    case 'action':
      // Neutral placeholder; patched with dynamic receipt after the run (for an
      // action, the sentence its confirm returns).
      return '✓ Processing…';
    case 'remember':
      return "✓ I'll remember that.";
    case 'forget':
      return '✓ Forgotten.';
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ messageId: string }> },
) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const mobileVersion = requireCompatibleMobileApiVersion(req);
    if (mobileVersion) return mobileVersion;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { messageId } = paramsSchema.parse(await params);

    const selectionSchema = z.object({
      selectedActions: z
        .array(z.enum(['create-invoice', 'save-receipt', 'add-inventory', 'ignore']))
        .optional(),
      // Room for file-intake adds (PM-168): required by confirmFileIntake when
      // the selection includes add-inventory.
      roomId: z.string().uuid().optional().nullable(),
      // Numbers the user corrected on the card before confirming. Only the
      // numbers travel — every id, name and reason comes from the persisted
      // proposal, so a tampered payload cannot retarget the action. See
      // lib/chat/proposal-edits.ts.
      edits: z
        .discriminatedUnion('tool', [
          z.object({ tool: z.literal('adjust-quantity'), delta: z.number().int() }),
          z.object({ tool: z.literal('move-stock'), quantity: z.number().int().min(1) }),
          z.object({
            tool: z.literal('add-inventory'),
            quantities: z.array(z.number().int().min(0)).min(1),
          }),
          // An action envelope's corrections, keyed by the `numbers` it declared;
          // applyProposalEdits rejects any key the card did not offer.
          z.object({ tool: z.literal('action'), numbers: z.record(z.string(), z.number().int()) }),
        ])
        .optional(),
    });
    // `.safeParse(...).data` would be undefined on ANY field failing, silently
    // collapsing a rejected edit into "no edit" — so a quantity the schema
    // refused (a decimal, an unsafe integer, a move of 0) confirmed the
    // ORIGINALLY STAGED number under a "✓ Confirmed" receipt, with no error
    // anywhere. That is exactly the coercion applyProposalEdits exists to
    // prevent, defeated by the parser in front of it. Reject instead.
    const rawBody: unknown = await req.json().catch(() => null);
    const parsedSelection = selectionSchema.safeParse(rawBody ?? {});
    if (!parsedSelection.success) {
      logger.warn('chat confirm: malformed selection', {
        messageId,
        issues: parsedSelection.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.code}`),
      });
      return fail('invalid input: that request was malformed — reload and try again', 422);
    }
    const selection = parsedSelection.data;
    const selectedActions = selection.selectedActions ?? [];
    const selectedRoomId = selection.roomId ?? null;
    const requestedEdits = selection.edits;
    const supabase = await createClient();

    const { data: msg } = await supabase
      .from('chat_messages')
      .select('id, thread_id, payload')
      .eq('id', messageId)
      .eq('organization_id', session.organizationId)
      .maybeSingle();
    if (!msg) return fail('Proposal not found', 404);

    // Supabase's generated types resolve `payload` as `Json`; cast the row to
    // the discriminated payload union so the type guard below narrows cleanly.
    const row = msg as unknown as { id: string; thread_id: string; payload: ChatMessagePayload };
    const payload = row.payload;
    if (!isTurnPayload(payload) || !payload.proposal) {
      return fail('No proposal on this message', 400);
    }
    // Apply any numbers the user corrected on the card. The edit is re-applied
    // to the SERVER's stored proposal, so only the number can differ — ids,
    // names and the reason string always come from the persisted row. A
    // On-hand is deliberately NOT checked here. apply_transfer holds a
    // `SELECT … FOR UPDATE` on the source row before comparing and decrementing
    // (20260722120100_transfer_row_locks.sql), so the only correct place to
    // check is inside that transaction — a pre-check here would just open a
    // window the lock exists to close.
    const edited = applyProposalEdits(payload.proposal, requestedEdits);
    if (!edited.ok) return fail(edited.reason, 422);
    const proposal = edited.proposal;
    const wasEdited = edited.changed;

    // Idempotency check — JSONB containment matches on the partial payload
    // shape so the order of keys in the stored value doesn't matter.
    const { data: existing } = await supabase
      .from('chat_messages')
      .select('id')
      .eq('thread_id', row.thread_id)
      .eq('organization_id', session.organizationId)
      .contains('payload', { kind: 'receipt', proposalRef: messageId });
    if ((existing ?? []).length > 0) return fail('Already resolved', 409);

    // Hard permission check — defense-in-depth against a stale or tampered
    // proposal row whose tool the user no longer has permission to run. A
    // bespoke tool resolves by name; an action envelope resolves by kind to its
    // registry entry, whose tool carries the same adminOnly/capability
    // declaration the loop's soft gate read. Research access is reconciled with
    // the role rule (see getChatCapabilities) so this gate agrees with the soft
    // gate and the HTTP research routes.
    const capabilities = await getChatCapabilities(supabase, session.userId, session.role);
    let action: ActionDefinition | undefined;
    let gate: { capability?: string; adminOnly?: boolean } | undefined;
    if (proposal.tool === 'action') {
      action = ACTIONS_BY_KIND[proposal.kind];
      gate = action?.tool;
    } else {
      const tool = TOOLS_BY_NAME[proposal.tool];
      gate = tool?.kind === 'write' ? tool : undefined;
    }
    if (!gate) return fail('Unknown proposal tool', 400);
    // Restock's preview allowlist gates a procurement confirm exactly as it
    // gates the HTTP route behind it — keyed off the TOOL NAME, which is what
    // the turn loop's build-time gate reads (`call.name`). A bespoke proposal
    // carries that name in `proposal.tool`; an action envelope carries the
    // literal 'action' there for every one of them, so the name has to come
    // from the registry entry resolved above. Reading `proposal.tool` alone
    // answered "not procurement" for every registry action regardless of what
    // it did, which would have let a procurement action be confirmed by
    // someone the loop and the HTTP route both refuse.
    if (proposalRequiresProcurementAccess(proposal, action)) {
      const gated = await requireRestockAccess(session);
      if (gated) return gated;
    }
    // Most tools gate on their single declared capability. file-intake is the
    // exception: confirming it can reach confirmAddInventory, so the requirement
    // depends on what the user selected — see requiredFileIntakeCapabilities.
    const required =
      proposal.tool === 'file-intake'
        ? requiredFileIntakeCapabilities(selectedActions)
        : gate.capability
          ? [gate.capability]
          : [];
    const denied =
      (gate.adminOnly === true && !canAdminister(session.role)) ||
      required.some((cap) => !capabilities.includes(cap));
    if (denied) {
      await createServiceRoleClient()
        .from('chat_messages')
        .insert({
          thread_id: row.thread_id,
          organization_id: session.organizationId,
          role: 'assistant',
          content: "Sorry — you don't have permission to do that.",
          payload: {
            kind: 'receipt',
            proposalRef: messageId,
            status: 'failed',
            error: 'permission denied',
          },
        });
      return fail('forbidden: capability', 403);
    }

    // find-savings spends API budget on confirm, so apply the stricter AI limiter
    // (in addition to the standard one above) before dispatching it.
    if (proposal.tool === 'find-savings') {
      const aiLimited = await checkRateLimit(rateLimiters.ai, session.userId);
      if (aiLimited) return aiLimited;
      const noCredit = await assertAiCredit(session.organizationId);
      if (noCredit) return noCredit;
    }

    // An add whose room was picked on the card rather than named in chat: the
    // id is the ONE part of a confirmed add that doesn't come from the persisted
    // proposal, so re-resolve it against this org (never trust the wire) — the
    // same check the file-intake path applies. Resolved BEFORE the claim below,
    // so a missing or foreign room leaves the card live to retry instead of
    // burning the single receipt the claim allows.
    let placedAdd: Extract<WriteProposal, { tool: 'add-inventory' }> | null = null;
    if (proposal.tool === 'add-inventory' && proposal.roomId == null) {
      if (!selectedRoomId) {
        return fail('invalid input: pick a room for these items before confirming', 422);
      }
      const room = await resolveConfirmedRoom(supabase, session.organizationId, selectedRoomId);
      if (!room) return fail('invalid input: that room is not in this workspace', 422);
      placedAdd = { ...proposal, roomId: room.roomId, roomName: room.roomName };
    }

    // Claim the proposal by inserting its receipt BEFORE dispatching the write.
    // The unique partial index (migration 0068) rejects a concurrent sibling
    // with SQLSTATE 23505, so the write below runs exactly once even under a
    // true double-submit race. Static receipts know their text now; the ones
    // whose text depends on the run (find-savings, file-intake, actions) are
    // patched after it.
    const { data: claimed, error: claimErr } = await createServiceRoleClient()
      .from('chat_messages')
      .insert({
        thread_id: row.thread_id,
        organization_id: session.organizationId,
        role: 'assistant',
        // Built from the EDITED proposal, so the receipt can never report a
        // number the user changed away from.
        content: humanReceipt(proposal),
        payload: {
          kind: 'receipt',
          proposalRef: messageId,
          status: 'confirmed',
          ...(wasEdited ? { edited: true } : {}),
        },
      })
      .select('id, role, content, payload, created_at')
      .single();
    if (claimErr) {
      // 23505 = unique_violation: a sibling request already claimed this proposal.
      if ((claimErr as { code?: string }).code === '23505') return fail('Already resolved', 409);
      return failInternal(claimErr);
    }
    const claimId = (claimed as { id: string }).id;

    // A receipt whose text depends on the run result, captured here to patch
    // the claim after the write succeeds.
    let dynamicReceipt: string | null = null;

    try {
      switch (proposal.tool) {
        case 'add-inventory':
          await confirmAddInventory(
            supabase,
            createServiceRoleClient(),
            session.organizationId,
            session.vertical,
            placedAdd ?? proposal,
          );
          break;
        case 'adjust-quantity':
          await confirmAdjustQuantity(supabase, proposal);
          break;
        case 'move-stock':
          await confirmMoveStock(supabase, proposal);
          break;
        case 'soft-remove-item':
          await confirmSoftRemoveItem(supabase, proposal);
          // Removing writes no count, so the minute sweep cannot see it.
          scheduleLowStockRefresh(session.organizationId);
          break;
        case 'snooze-rec':
          await confirmSnoozeRec(supabase, proposal);
          break;
        case 'unsnooze-rec':
          await confirmUnsnoozeRec(supabase, proposal);
          break;
        case 'dismiss-rec':
          await confirmDismissRec(supabase, proposal);
          break;
        case 'accept-rec': {
          const r = await confirmAcceptRec(supabase, proposal);
          // If the secondary vendor write failed (or had no work to do for
          // an interesting reason), Argus emits a follow-up so the user is not
          // misled by the "✓ Accepted …" receipt.
          if (r.vendorError) {
            await createServiceRoleClient()
              .from('chat_messages')
              .insert({
                thread_id: row.thread_id,
                organization_id: session.organizationId,
                role: 'assistant',
                content: `Accepted — but I couldn't set the primary vendor: ${r.vendorError}. You can edit it from the inventory tab.`,
                payload: null,
              });
          }
          break;
        }
        case 'set-optimization-mode':
          await confirmSetOptimizationMode(supabase, proposal);
          break;
        case 'confirm-invoice': {
          const r = await confirmConfirmInvoice(supabase, proposal);
          const invoiceProposal = proposal;
          after(async () => {
            try {
              const grow = await growVendorFromInvoice(
                supabase,
                session.organizationId,
                session.userId,
                invoiceProposal.vendorName,
              );
              // Feed the invoice's line prices into the vendor_prices cache,
              // attributed to the invoice's vendor. Best-effort: the confirm is
              // already durable. See ingest-invoice-prices.
              if (grow.vendor?.id) {
                const { data: inv } = await supabase
                  .from('invoices')
                  .select('invoice_date')
                  .eq('id', invoiceProposal.invoiceId)
                  .eq('organization_id', session.organizationId)
                  .maybeSingle();
                const quotedAt =
                  (inv as { invoice_date?: string | null } | null)?.invoice_date ??
                  new Date().toISOString();
                await ingestInvoiceLinePrices(supabase, {
                  organizationId: session.organizationId,
                  vendorId: grow.vendor.id,
                  quotedAt,
                  lines: invoiceProposal.lines.map((l) => ({
                    inventoryItemId: l.inventoryItemId,
                    unitPrice: l.unitPrice,
                  })),
                });
              }
            } catch (err) {
              logger.warn('chat invoice auto-grow / price ingest failed', {
                invoiceId: r.invoiceId,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          });
          break;
        }
        case 'add-vendor':
          await confirmAddVendor(supabase, session.organizationId, session.userId, proposal);
          break;
        case 'remove-vendor':
          await confirmRemoveVendor(supabase, session.organizationId, proposal);
          break;
        case 'edit-inventory':
          await confirmEditInventory(supabase, proposal);
          break;
        case 'remember':
          await confirmRemember(supabase, session.organizationId, session.userId, proposal);
          break;
        case 'forget':
          await confirmForget(supabase, session.organizationId, session.userId, proposal);
          break;
        case 'find-savings': {
          // Service-role client + session org (the engine writes are service-role
          // only; tenant scoping is stamped here). See confirmFindSavings.
          const result = await confirmFindSavings(
            createServiceRoleClient(),
            session.organizationId,
            proposal,
          );
          dynamicReceipt = findSavingsReceipt(proposal, result);
          break;
        }
        case 'file-intake': {
          const { confirmFileIntake } = await import('@/lib/chat/tools/file-intake');
          const r = await confirmFileIntake(
            supabase,
            createServiceRoleClient(),
            session.organizationId,
            session.userId,
            session.vertical,
            proposal,
            selectedActions,
            selectedRoomId,
          );
          const parts: string[] = [];
          if (r.invoiceId) parts.push('saved the record');
          if (r.appliedInventory) parts.push('updated inventory');
          dynamicReceipt = parts.length ? `✓ ${parts.join(' and ')}.` : '✓ Kept as context only.';
          break;
        }
        case 'action':
          // Resolved by the gate above, which 400s on an unknown kind.
          dynamicReceipt = await confirmAction(
            action!,
            { sb: supabase, session, origin: getRequestOrigin(req) },
            proposal,
          );
          break;
      }
    } catch (err) {
      const sanitized = sanitizeToolError(err);
      // Log the raw error server-side so operators can diagnose; the receipt
      // only carries the sanitized category, which is safe to expose. The claim
      // already inserted is downgraded in place to a failed receipt.
      logger.error('chat confirm dispatch failed', {
        tool: proposal.tool,
        error: err instanceof Error ? err.message : String(err),
      });
      // The machine-readable category stays sanitized; the sentence shown to the
      // user prefers our own RPC wording when there is any ("Only 8 on hand to
      // move" beats "invalid input", especially right after they edited that
      // very number). See writeFailureMessage — allowlisted prefixes only.
      const failedContent = `Couldn't complete that — ${writeFailureMessage(err)}.`;
      const failedPayload = {
        kind: 'receipt' as const,
        proposalRef: messageId,
        status: 'failed' as const,
        error: sanitized,
      };
      const { data: failed } = await createServiceRoleClient()
        .from('chat_messages')
        .update({ content: failedContent, payload: failedPayload })
        .eq('id', claimId)
        .eq('organization_id', session.organizationId)
        .select('id, role, content, payload, created_at')
        .single();
      // Defense-in-depth: never report a failed write as a success. If the
      // in-place downgrade returned no row (e.g. the row was not visible to
      // the UPDATE), fall back to the claim row with the failure content and
      // payload overlaid, so the client still sees the failure even when the
      // persisted downgrade did not round-trip.
      return ok(failed ?? { ...claimed, content: failedContent, payload: failedPayload });
    }

    // Write succeeded. A dynamic receipt is patched onto the claim; every other
    // tool's claim text is already correct.
    if (dynamicReceipt) {
      const { data: updated } = await createServiceRoleClient()
        .from('chat_messages')
        .update({ content: dynamicReceipt })
        .eq('id', claimId)
        .eq('organization_id', session.organizationId)
        .select('id, role, content, payload, created_at')
        .single();
      return ok(updated ?? claimed);
    }
    return ok(claimed);
  } catch (err) {
    return fromError(err);
  }
}
