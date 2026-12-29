import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, failInternal, fromError } from '@/lib/api/respond';
import { getRequestOrigin } from '@/lib/url/origin';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { UPLOAD_RESOURCES } from '@/lib/uploads/resources';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireCompatibleMobileApiVersion } from '@/lib/mobile/version';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { reportsNotIncludedSentence } from '@/lib/chat/actions/reports';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { requiresProcurementAccess } from '@/lib/chat/tools/procurement-access';
import type { Json } from '@procuremate/shared-types/database.types';
import { getAnthropic } from '@/lib/claude/client';
import { logger } from '@/lib/logger';
import { runChatTurn } from '@/lib/chat/loop';
import { chooseChatModel } from '@/lib/chat/model-router';
import { coerceTier } from '@/lib/ai-credit/tiers';
import { modelsForTier } from '@/lib/ai-credit/tier-models';
import { generateThreadTitle, DEFAULT_THREAD_TITLE } from '@/lib/chat/title';
import { buildClaudeHistory, rowAttachmentPath, type StoredChatRow } from '@/lib/chat/history';
import { buildChatSystemPrompt } from '@/lib/chat/system-prompt';
import { getChatCapabilities } from '@/lib/chat/capabilities';
import { findProductFeature } from '@/lib/chat/product-guide';
import { listChatMemories } from '@/lib/chat/memories';
import { loadTimelineActivity } from '@/lib/history/activity-load';
import {
  buildRememberProposal,
  buildForgetProposal,
  listMemoriesTool,
} from '@/lib/chat/tools/memories';
import { TOOLS_BY_NAME } from '@/lib/chat/tools';
import { ACTIONS, READS, buildAction, runRead } from '@/lib/chat/actions';
import { itemIntelligenceRead } from '@/lib/chat/actions/item-intelligence';
import {
  listLowStock,
  listActiveRecsForChat,
  listPendingInvoices,
  listRecentActivity,
  savingsSummary,
  searchInventory,
  itemsInLocation,
  rebalanceCheck,
  itemPrices,
  savingsRealized,
  reorderPlan,
  explainRec,
  biggestOpportunity,
  reviewInvoice,
  listVendors,
  savingsTrend,
} from '@/lib/chat/tools/reads';
import {
  buildAddInventoryProposal,
  buildAdjustQuantityProposal,
  buildMoveStockProposal,
  buildSoftRemoveItemProposal,
  buildSnoozeRecProposal,
  buildUnsnoozeRecProposal,
  buildDismissRecProposal,
  buildAcceptRecProposal,
  buildSetOptimizationModeProposal,
  buildConfirmInvoiceProposal,
  buildAddVendorProposal,
  buildRemoveVendorProposal,
  buildEditInventoryProposal,
  buildFindSavingsProposal,
} from '@/lib/chat/tools/writes';
import { buildSourceBlock } from '@/lib/claude/source-block';
import { buildFileIntakeProposal, fileIntakeInput } from '@/lib/chat/tools/file-intake';
import { sanitizeToolError, describeChatFailure, ToolError } from '@/lib/chat/sanitize';
import {
  createStreamingAnthropic,
  loadScriptedStreamingAnthropic,
} from '@/lib/chat/anthropic-stream';
import { createStreamingOpenAI } from '@/lib/chat/openai-stream';
import { createFallbackStreaming } from '@/lib/chat/provider-fallback';
import { encodeSSE } from '@/lib/chat/sse';
import type {
  ChatStreamEvent,
  StreamedMessage,
  ToolResult,
  ReadSummary,
  WriteProposal,
  FollowUp,
} from '@/lib/chat/types';
import type {
  ImageBlock,
  DocumentBlock,
  AnthropicBlock,
  StreamingAnthropic,
} from '@/lib/chat/anthropic-stream';

export const dynamic = 'force-dynamic';
// A turn with an attachment runs Claude vision over a (possibly multi-page PDF)
// file across the tool loop — same headroom the invoice OCR + confirm routes use.
export const maxDuration = 300;

const schema = z.object({
  threadId: z.string().uuid(),
  message: z.string().min(1).max(20000),
  attachment: z.object({ path: z.string(), mime: z.string(), name: z.string() }).optional(),
});

// MIME types Claude vision accepts (must match buildSourceBlock's source types).
const ATTACHMENT_VISION_MIME = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

// Cap how many earlier-turn files we re-download and replay into history each
// turn. A file stays in context for the life of the thread, but replaying every
// file in a long, file-heavy thread would balloon latency and tokens — so we
// replay the most recent N (the cross-turn cache then keeps re-reads cheap).
const MAX_REPLAYED_ATTACHMENTS = 6;

/**
 * Logs the inter-turn gap (seconds since this user's previous turn in the
 * thread) so the cross-turn cache TTL in lib/chat/loop.ts can be tuned from the
 * real gap distribution. No-op when there is no prior user turn (the first
 * message in a thread has no gap to measure). Caller gates this on
 * LOG_CACHE_USAGE. Emits one structured line per turn:
 *   { subsystem: 'web:mate-chat', threadId, gapSeconds }
 */
function logInterTurnGap(
  threadId: string,
  priorRows: readonly { role: string; created_at: string }[],
): void {
  let prevUserAt: string | null = null;
  for (let i = priorRows.length - 1; i >= 0; i--) {
    if (priorRows[i]!.role === 'user') {
      prevUserAt = priorRows[i]!.created_at;
      break;
    }
  }
  if (!prevUserAt) return; // first user turn in this thread — no gap yet
  const gapSeconds = Math.round((Date.now() - new Date(prevUserAt).getTime()) / 1000);
  if (!Number.isFinite(gapSeconds) || gapSeconds < 0) return;
  logger.info('mate-chat inter-turn gap', {
    subsystem: 'web:mate-chat',
    threadId,
    gapSeconds,
  });
}

/**
 * Re-download the files attached on earlier user turns in this thread and build
 * the vision blocks to replay into history, keyed by storage path. Returns the
 * most recent MAX_REPLAYED_ATTACHMENTS (de-duped by path); older files are
 * dropped from context — logged, never silent. Each path is re-validated with
 * the same org-prefix + MIME guards as the current-turn attachment, so a forged
 * payload can't reach another org's object or a non-vision file.
 */
async function buildReplayAttachmentBlocks(
  supabase: Awaited<ReturnType<typeof createClient>>,
  organizationId: string,
  threadId: string,
  rows: StoredChatRow[],
): Promise<Map<string, AnthropicBlock[]>> {
  const refs: { path: string; mime: string }[] = [];
  const seen = new Set<string>();
  // Walk newest-first so the cap keeps the most recent files.
  for (let i = rows.length - 1; i >= 0 && refs.length < MAX_REPLAYED_ATTACHMENTS; i--) {
    const row = rows[i]!;
    if (row.role !== 'user') continue;
    const att = row.payload?.kind === 'turn' ? row.payload.attachment : undefined;
    if (!att || seen.has(att.path)) continue;
    if (
      !att.path.startsWith(`org/${organizationId}/`) ||
      att.path.includes('..') ||
      att.path.includes('\\') ||
      !ATTACHMENT_VISION_MIME.has(att.mime)
    ) {
      continue;
    }
    seen.add(att.path);
    refs.push({ path: att.path, mime: att.mime });
  }

  // Surface the cap rather than silently truncating context.
  const totalAttachments = rows.filter(
    (r) => r.role === 'user' && rowAttachmentPath(r.payload) !== null,
  ).length;
  if (totalAttachments > refs.length) {
    logger.warn('mate-chat: replaying only the most recent attachments', {
      subsystem: 'web:mate-chat',
      threadId,
      replayed: refs.length,
      total: totalAttachments,
    });
  }

  const blocks = new Map<string, AnthropicBlock[]>();
  await Promise.all(
    refs.map(async ({ path, mime }) => {
      const dl = await supabase.storage.from('chat-attachments').download(path);
      if (dl.error || !dl.data) {
        logger.warn('mate-chat: could not re-download prior attachment', {
          subsystem: 'web:mate-chat',
          path,
          error: dl.error?.message,
        });
        return;
      }
      const b64 = Buffer.from(await dl.data.arrayBuffer()).toString('base64');
      try {
        blocks.set(path, [buildSourceBlock(b64, mime)]);
      } catch {
        logger.warn('mate-chat: unsupported prior attachment mime', {
          subsystem: 'web:mate-chat',
          path,
          mime,
        });
      }
    }),
  );
  return blocks;
}

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const mobileVersion = requireCompatibleMobileApiVersion(req);
    if (mobileVersion) return mobileVersion;

    const limited = await checkRateLimit(rateLimiters.ai, session.userId);
    if (limited) return limited;

    const noCredit = await assertAiCredit(session.organizationId);

    if (noCredit) return noCredit;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const body = schema.parse(await req.json());
    const supabase = await createClient();

    // 1. Thread must exist and belong to the user's org. `title` is read so the
    //    first turn can auto-name a still-default thread (see below).
    const { data: thread, error: threadError } = await supabase
      .from('chat_threads')
      .select('id, title')
      .eq('id', body.threadId)
      .eq('organization_id', session.organizationId)
      // Conversations are private to their author (20260728012940), so a turn
      // can only ever be posted into your own thread.
      .eq('created_by', session.userId)
      .maybeSingle();
    if (threadError) return failInternal(threadError);
    if (!thread) return fail('Thread not found', 404);

    // The org's chosen tier decides WHICH models are on the table; the router
    // then picks between them for this message. Without the tier this route
    // silently ran 'balanced' for everyone, so an org that picked "Fast &
    // cheap" to cap its burn was billed at Sonnet/Opus rates anyway.
    const { data: orgTier } = await supabase
      .from('organizations')
      .select('ai_model_tier')
      .eq('id', session.organizationId)
      .maybeSingle();

    // Per-turn model routing (P4): on the balanced tier, analytical asks get the
    // stronger escalation model and routine lookups stay on the primary;
    // fast/capable pin a single model. Deterministic from the message so it's
    // cache-stable. CHAT_MODEL_ESCALATION=false forces primary (spend off-switch).
    const tier = coerceTier(orgTier?.ai_model_tier);
    const modelChoice = chooseChatModel(body.message, {
      enabled: process.env.CHAT_MODEL_ESCALATION !== 'false',
      tier,
    });

    // 2. Load prior turns BEFORE inserting the new user message, so Argus is
    //    stateful across the session (otherwise "yes, confirm it" has no
    //    context). buildClaudeHistory maps rows → alternating user/assistant.
    //    Read the NEWEST 200 — ascending + limit returned the thread's opening
    //    200 rows, so past that point recent context was never replayed — and
    //    reverse at once so everything downstream keeps seeing oldest-first.
    const { data: newestFirst, error: priorRowsError } = await supabase
      .from('chat_messages')
      .select('role, content, payload, created_at')
      .eq('thread_id', body.threadId)
      .eq('organization_id', session.organizationId)
      .order('created_at', { ascending: false })
      .limit(200);
    if (priorRowsError) return failInternal(priorRowsError);
    const priorRows = (newestFirst ?? []).reverse();

    // Inter-turn-gap instrumentation (gated on LOG_CACHE_USAGE): the seconds
    // since this user's previous turn in the thread, logged as a raw timestamp
    // delta. Aggregating these gives the actual inter-turn-gap distribution so
    // the cross-turn cache TTL (1h vs 5m in lib/chat/loop.ts) can be set from
    // data — NOT inferred from cache read=0. Measured here because this is where
    // the persisted created_at timestamps live.
    if (process.env.LOG_CACHE_USAGE === 'true') {
      logInterTurnGap(body.threadId, priorRows);
    }

    // Re-inject files attached on earlier turns so Argus can still see them when
    // the user follows up — otherwise the image/PDF is dropped after its upload
    // turn and Argus "forgets" it. The bytes aren't on the row, so re-download
    // each from the chat-attachments bucket and rebuild a vision block. Scoped
    // to this thread's rows, so a new chat (new thread, no prior rows) starts
    // clean automatically.
    const attachmentBlocks = await buildReplayAttachmentBlocks(
      supabase,
      session.organizationId,
      body.threadId,
      priorRows as StoredChatRow[],
    );
    const history = buildClaudeHistory(priorRows as StoredChatRow[], attachmentBlocks);

    // 3. Optionally download the attached file and build a vision content block
    //    so Claude can read it in the same turn.
    let userContentPrefix: (ImageBlock | DocumentBlock)[] | undefined;
    if (body.attachment) {
      const { path, mime } = body.attachment;
      // Defense-in-depth over the chat-attachments storage RLS: the path is
      // client-supplied, so verify it sits under THIS org's prefix (no traversal)
      // before downloading, and that the MIME is one Claude vision accepts. A
      // forged path can't reach another org's object even if RLS were relaxed.
      if (
        !UPLOAD_RESOURCES['chat-attachment'].ownsKey(path, session.organizationId, session.userId)
      ) {
        return fail('Invalid attachment path', 403);
      }
      if (!ATTACHMENT_VISION_MIME.has(mime)) {
        return fail('Unsupported attachment type', 415);
      }
      const dl = await supabase.storage.from('chat-attachments').download(path);
      if (dl.error || !dl.data) {
        // Don't silently proceed without the file — Argus would answer as if no
        // attachment existed. Surface it so the user can re-try.
        return fail('Could not read the attached file. Please re-upload and try again.', 502);
      }
      const b64 = Buffer.from(await dl.data.arrayBuffer()).toString('base64');
      userContentPrefix = [buildSourceBlock(b64, mime)];
    }

    // 3. Resolve granted capabilities. Research access is reconciled with the
    //    role rule here (owner/manager always, staff never) so the system-prompt
    //    copy and the soft gate below agree with the HTTP research routes.
    const capabilities = await getChatCapabilities(supabase, session.userId, session.role);

    // Standing notes (PM-168). Stable created_at order means the block — and
    // the cached prompt prefix — is byte-identical between edits. Best-effort:
    // a memory hiccup must never take down chat.
    const memories = await listChatMemories(supabase, session.organizationId, session.userId).catch(
      (err) => {
        logger.warn('chat memories load failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        return [];
      },
    );

    // The system prompt is the cached prefix — keep it built from session-stable
    // inputs only (org, vertical, role, capabilities, standing notes). It
    // deliberately carries no workspace counts: stats both hurt accuracy (Claude
    // answered from the SKU count instead of calling search-inventory) and, being
    // recomputed every turn, would be a per-request value leaking into the
    // cached block.
    const baseSystemPrompt = buildChatSystemPrompt({
      orgName: session.organizationName,
      vertical: session.vertical,
      role: session.role,
      capabilities,
      memories: memories.map((m) => m.content),
    });
    const systemPrompt = body.attachment
      ? `${baseSystemPrompt}\n\nIf the user's message includes an attached file, read it, then call the file-intake tool with what you found (detected type; vendor/date/total and line items for an invoice or receipt; or detected stock items for a photo). Never create records directly — the user confirms actions on the card.`
      : baseSystemPrompt;

    // 4. Build the tool dispatcher closure.
    const orgId = session.organizationId;
    const dispatchTool = async (call: {
      name: string;
      input: Record<string, unknown>;
    }): Promise<ToolResult> => {
      const tool = TOOLS_BY_NAME[call.name];
      if (!tool) {
        return { kind: 'error', error: 'invalid input' };
      }
      const parsed = tool.inputSchema.safeParse(call.input);
      if (!parsed.success) {
        // Return (don't throw) a per-field error so the loop feeds the detail
        // back to Claude and it can self-correct on the next iteration — e.g.
        // round a decimal quantity to a whole number — instead of the loop
        // swallowing the cause as a generic "invalid input" and giving up after
        // three blind retries (the add-to-inventory "Failed — invalid input").
        const detail = parsed.error.issues
          .map((iss) => `${iss.path.join('.') || 'input'}: ${iss.message}`)
          .join('; ');
        return { kind: 'error', error: 'invalid input', detail: `invalid input — ${detail}` };
      }
      // Role gate for admin-only tools — the same line POST /api/team and
      // /api/receiving/check-in draw, so Argus refuses exactly who the buttons
      // refuse. Hard-checked again at confirm.
      if (tool.adminOnly && !canAdminister(session.role)) {
        return {
          kind: 'error',
          error: 'permission denied',
          detail: 'Only owners and managers can do that.',
        };
      }
      // Soft capability gate (system prompt already told Claude not to;
      // hard check happens at confirm time).
      if (tool.kind === 'write' && tool.capability && !capabilities.includes(tool.capability)) {
        return { kind: 'error', error: 'permission denied' };
      }
      try {
        if (requiresProcurementAccess(call.name)) {
          const gated = await requireRestockAccess(session);
          if (gated) {
            const body = (await gated.json()) as { error: { message: string } };
            return { kind: 'error', error: 'permission denied', detail: body.error.message };
          }
        }
        const args = parsed.data;
        switch (call.name) {
          case 'list-low-stock': {
            const r = await listLowStock(supabase, orgId);
            return { kind: 'read', data: r, resultCount: r.items.length };
          }
          case 'list-active-recs': {
            const r = await listActiveRecsForChat(supabase, orgId);
            return { kind: 'read', data: r, resultCount: r.items.length };
          }
          case 'list-pending-invoices': {
            const r = await listPendingInvoices(supabase, orgId);
            return { kind: 'read', data: r, resultCount: r.items.length };
          }
          case 'list-recent-activity': {
            // audit_log RLS is owner/manager-only (20260708120000): a staff read
            // comes back empty and Argus would relay "no recent activity" as a
            // fact. Say why, and point at the feed staff CAN read.
            if (session.role === 'staff') {
              return {
                kind: 'error',
                error: 'permission denied',
                detail:
                  'Audit history is only available to owners and managers. Use timeline-activity for who moved, received, or adjusted stock.',
              };
            }
            const r = await listRecentActivity(supabase, orgId);
            return { kind: 'read', data: r, resultCount: r.items.length };
          }
          case 'savings-summary': {
            const r = await savingsSummary(supabase, orgId);
            return { kind: 'read', data: r, resultCount: r.recCount };
          }
          case 'find-feature': {
            const a = args as { query: string };
            // The Buy board, its Move and Orders tabs and Purchasing settings sit
            // behind the Restock rollout allowlist — the same gate the pages and
            // routes apply. findProductFeature fails CLOSED without an
            // answer, so it must be handed the real one: null when this session
            // may open them, otherwise the gate's own sentence.
            const gated = await requireRestockAccess(session);
            const restockRefusal = gated
              ? ((await gated.json()) as { error: { message: string } }).error.message
              : null;
            const r = findProductFeature(a.query, { role: session.role, restockRefusal });
            return { kind: 'read', data: r, resultCount: r.matched ? 1 : 0 };
          }
          case 'list-vendors': {
            const r = await listVendors(supabase, orgId);
            return { kind: 'read', data: r, resultCount: r.vendors.length };
          }
          case 'search-inventory': {
            const a = args as { query: string };
            const r = await searchInventory(supabase, orgId, a.query);
            return { kind: 'read', data: r, resultCount: r.items.length };
          }
          case 'items-in-location': {
            const a = args as { location: string };
            const r = await itemsInLocation(supabase, orgId, a.location);
            return { kind: 'read', data: r, resultCount: r.items.length };
          }
          case 'timeline-activity': {
            const a = args as {
              item?: string;
              location?: string;
              person?: string;
              days?: number;
              direction?: 'in' | 'out' | 'moves' | 'all';
            };
            const r = await loadTimelineActivity(supabase, orgId, a);
            return { kind: 'read', data: r, resultCount: r.events.length };
          }
          case 'rebalance-check': {
            const a = args as { query: string };
            const r = await rebalanceCheck(supabase, orgId, a.query);
            return { kind: 'read', data: r, resultCount: r.decisions.length };
          }
          case 'item-prices': {
            const a = args as { itemId: string };
            const r = await itemPrices(supabase, orgId, a.itemId);
            return { kind: 'read', data: r, resultCount: r.offers.length };
          }
          case 'should-i-buy': {
            return await runRead(
              itemIntelligenceRead,
              { sb: supabase, session, origin: getRequestOrigin(req) },
              args,
            );
          }
          case 'savings-realized': {
            // The Savings report is Pro only (app/(app)/reports/savings/page.tsx
            // refuses anything else), so a Starter workspace is told so here in
            // the same words the reports read uses, rather than handed the figure
            // the page withholds.
            const billing = await loadBillingPlan(supabase, orgId);
            if (billing.plan !== 'pro') {
              return {
                kind: 'read',
                data: { notIncluded: reportsNotIncludedSentence(session.role) },
                resultCount: 0,
              };
            }
            const r = await savingsRealized(supabase, orgId);
            return { kind: 'read', data: r, resultCount: r.byItem.length };
          }
          case 'savings-trend': {
            const r = await savingsTrend(supabase, orgId);
            return { kind: 'read', data: r, resultCount: r.points.length };
          }
          case 'reorder-plan': {
            const a = args as {
              window?: 'today' | 'this_week' | 'this_month';
              mode?: 'smart' | 'cheapest' | 'consolidated';
            };
            const r = await reorderPlan(supabase, orgId, a);
            return { kind: 'read', data: r, resultCount: r.items.length };
          }
          case 'explain-rec': {
            const a = args as { recId: string };
            const r = await explainRec(supabase, orgId, a.recId);
            return { kind: 'read', data: r, resultCount: r.rec ? 1 : 0 };
          }
          case 'biggest-opportunity': {
            const a = args as {
              limit?: number;
              mode?: 'smart' | 'cheapest' | 'consolidated';
            };
            const r = await biggestOpportunity(supabase, orgId, a);
            return { kind: 'read', data: r, resultCount: r.items.length };
          }
          case 'review-invoice': {
            const a = args as { invoiceId: string };
            const r = await reviewInvoice(supabase, orgId, a.invoiceId);
            return {
              kind: 'read',
              data: r,
              resultCount: r.matched.length + r.unrecognized.length,
            };
          }
          case 'list-memories': {
            const r = await listMemoriesTool(supabase, orgId, session.userId);
            return { kind: 'read', data: r, resultCount: r.items.length };
          }
          case 'remember':
            return await buildRememberProposal(supabase, orgId, session.userId, args as never);
          case 'forget':
            return await buildForgetProposal(supabase, orgId, session.userId, args as never);
          case 'add-inventory':
            return await buildAddInventoryProposal(supabase, orgId, args as never);
          case 'adjust-quantity':
            return await buildAdjustQuantityProposal(supabase, orgId, args as never);
          case 'move-stock':
            return await buildMoveStockProposal(supabase, orgId, args as never);
          case 'soft-remove-item':
            return await buildSoftRemoveItemProposal(supabase, orgId, args as never);
          case 'snooze-rec':
            return await buildSnoozeRecProposal(supabase, orgId, args as never);
          case 'unsnooze-rec':
            return await buildUnsnoozeRecProposal(supabase, orgId, args as never);
          case 'dismiss-rec':
            return await buildDismissRecProposal(supabase, orgId, args as never);
          case 'accept-rec':
            return await buildAcceptRecProposal(supabase, orgId, args as never);
          case 'set-optimization-mode':
            return await buildSetOptimizationModeProposal(supabase, orgId, args as never);
          case 'confirm-invoice':
            return await buildConfirmInvoiceProposal(supabase, orgId, args as never);
          case 'add-vendor':
            return await buildAddVendorProposal(supabase, orgId, args as never);
          case 'remove-vendor':
            return await buildRemoveVendorProposal(supabase, orgId, args as never);
          case 'edit-inventory':
            return await buildEditInventoryProposal(supabase, orgId, args as never);
          case 'find-savings':
            return await buildFindSavingsProposal(supabase, orgId, args as never);
          case 'file-intake': {
            if (!body.attachment) {
              return {
                kind: 'error',
                error: 'invalid input',
                detail: 'No attachment on this turn.',
              };
            }
            const parsed = fileIntakeInput.parse(args);
            return { kind: 'write', proposal: buildFileIntakeProposal(body.attachment, parsed) };
          }
          default: {
            // Every tool not named above came from the registries
            // (readTools() / actionTools()) and runs through its one seam.
            const ctx = { sb: supabase, session, origin: getRequestOrigin(req) };
            const read = READS.find((r) => r.tool.name === call.name);
            if (read) return await runRead(read, ctx, args);
            const action = ACTIONS.find((a) => a.tool.name === call.name);
            if (action) return await buildAction(action, ctx, args);
            return { kind: 'error', error: 'invalid input' };
          }
        }
      } catch (err) {
        // A builder's own guidance travels as detail so the model can relay or
        // self-correct on it; anything else (a raw driver error) is only ever a
        // category — see ToolError.
        if (err instanceof ToolError) {
          return { kind: 'error', error: err.category, detail: err.detail };
        }
        return { kind: 'error', error: sanitizeToolError(err) };
      }
    };

    // 5. Run the loop as a stream. When OPENAI_API_KEY is set, wrap the primary
    // Anthropic provider so a turn that fails on Anthropic (bad/expired key,
    // rate-limit, outage) transparently falls back to OpenAI — the loop is
    // provider-agnostic (StreamingAnthropic interface), so it never notices.
    const scripted =
      process.env.NODE_ENV !== 'production' && process.env.CHAT_TEST_SCRIPT_PATH
        ? loadScriptedStreamingAnthropic(process.env.CHAT_TEST_SCRIPT_PATH)
        : null;
    const openaiKey = process.env.OPENAI_API_KEY;
    // getAnthropic() THROWS synchronously when ANTHROPIC_API_KEY is absent, so we
    // must not construct the Anthropic primary unless its key is present —
    // otherwise an OpenAI-only deployment would 500 on every turn before the
    // fallback is ever reached. Present-but-invalid keys (the common case) still
    // construct fine and fall back on the 401 at request time.
    const hasAnthropicKey = !!process.env.ANTHROPIC_API_KEY;
    // Honor the org's tier on fallback too. Without this, a "Fast & cheap" org
    // that falls back during an Anthropic outage silently ran the balanced
    // gpt-4o (~15x the cost/token of its tier's gpt-4o-mini), breaking the very
    // spend floor the tier promises. modelsForTier reads the same OPENAI_* env
    // overrides the hardcoded default used to.
    const openaiFallbackModel = modelsForTier(tier).openai;
    const makeOpenAI = () =>
      createStreamingOpenAI({
        apiKey: openaiKey ?? '',
        model: openaiFallbackModel,
      });
    let anthropic: StreamingAnthropic;
    if (scripted) {
      anthropic = scripted;
    } else if (hasAnthropicKey) {
      const primary = createStreamingAnthropic(getAnthropic());
      anthropic = openaiKey
        ? createFallbackStreaming(primary, makeOpenAI, {
            onFallback: (err) =>
              logger.warn('mate-chat: Anthropic failed — falling back to OpenAI', {
                message: err instanceof Error ? err.message : String(err),
              }),
          })
        : primary;
    } else if (openaiKey) {
      // OpenAI-only deployment: serve chat directly from OpenAI.
      anthropic = makeOpenAI();
    } else {
      // Neither key set: preserve the explicit "missing ANTHROPIC_API_KEY" throw.
      anthropic = createStreamingAnthropic(getAnthropic());
    }

    // The user row is written only once the turn has a reply to pair it with
    // (a finished answer or a "(stopped)") — never on the error path — so a
    // failed turn followed by "Try again" can't leave two identical user rows
    // and bill the prompt twice. History was built from the rows that already
    // existed, so nothing upstream depends on this insert. When an attachment
    // is present, its ref rides on the payload so clients can re-render the
    // thumbnail.
    const persistUser = async (): Promise<void> => {
      const { error } = await createServiceRoleClient()
        .from('chat_messages')
        .insert({
          thread_id: body.threadId,
          organization_id: session.organizationId,
          role: 'user',
          content: body.message,
          payload: body.attachment ? { kind: 'turn', attachment: body.attachment } : null,
        });
      // The reply is still persisted: losing the prompt text is better than
      // losing the answer the user is already reading.
      if (error) {
        logger.error('mate-chat: could not persist user message', {
          threadId: body.threadId,
          error: error.message,
        });
      }
    };

    const persistAssistant = async (
      content: string,
      readSummary: ReadSummary[],
      proposal: WriteProposal | undefined,
      suggestions: FollowUp[],
    ): Promise<StreamedMessage | null> => {
      const payload =
        readSummary.length === 0 && !proposal && suggestions.length === 0
          ? null
          : { kind: 'turn' as const, readSummary, proposal, suggestions };
      const { data, error } = await createServiceRoleClient()
        .from('chat_messages')
        .insert({
          thread_id: body.threadId,
          organization_id: session.organizationId,
          role: 'assistant',
          content,
          payload: payload as Json,
        })
        .select('id, role, content, payload, created_at')
        .single();
      if (error || !data) return null;
      return data as unknown as StreamedMessage;
    };

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (e: ChatStreamEvent) => controller.enqueue(encoder.encode(encodeSSE(e)));
        let accumulated = '';
        let proposal: WriteProposal | undefined;
        let readSummary: ReadSummary[] = [];
        let suggestions: FollowUp[] = [];
        try {
          const result = await runChatTurn(
            {
              anthropic,
              dispatchTool,
              signal: req.signal,
              model: modelChoice.model,
              meter: { orgId: session.organizationId },
            },
            {
              systemPrompt,
              userMessage: body.message,
              history,
              maxIterations: 8,
              userContentPrefix,
            },
            (e) => {
              if (e.type === 'text') accumulated += e.delta;
              if (e.type === 'proposal') proposal = e.proposal;
              send(e);
            },
          );
          accumulated = result.finalText;
          proposal = result.proposal;
          readSummary = result.readSummary;
          suggestions = result.suggestions;
        } catch (err) {
          if (req.signal.aborted) {
            await persistUser();
            const saved = await persistAssistant(
              accumulated || '(stopped)',
              readSummary,
              proposal,
              suggestions,
            );
            if (saved) send({ type: 'done', message: saved });
            controller.close();
            return;
          }
          // Log the raw cause server-side before sanitizing for the client — the
          // stream only carries a friendly message, so without this a failed turn
          // (e.g. both providers down) leaves no record of WHY.
          logger.error('mate-chat turn failed', {
            threadId: body.threadId,
            errorName: err instanceof Error ? err.name : undefined,
            message: err instanceof Error ? err.message : String(err),
          });
          // Honest failure copy: an auth/rate-limit/outage must not read as
          // "invalid input" (which blames the user for a backend problem).
          send({ type: 'error', message: describeChatFailure(err) });
          controller.close();
          return;
        }
        await persistUser();
        const saved = await persistAssistant(accumulated, readSummary, proposal, suggestions);
        if (saved) send({ type: 'done', message: saved });
        else send({ type: 'error', message: 'Could not save the reply.' });
        // Auto-name a still-default thread from the opening exchange. Done before
        // controller.close() so the client's post-stream refreshThreads() shows
        // the new title immediately; the `.eq('title', …)` guard makes it fire
        // once per thread and stay race-safe. Never blocks the visible reply —
        // 'done' was already sent above.
        if (saved && thread.title === DEFAULT_THREAD_TITLE) {
          const title = await generateThreadTitle(body.message, accumulated, {
            orgId: session.organizationId,
          });
          if (title) {
            await supabase
              .from('chat_threads')
              .update({ title })
              .eq('id', body.threadId)
              .eq('organization_id', session.organizationId)
              .eq('created_by', session.userId)
              .eq('title', DEFAULT_THREAD_TITLE);
          }
        }
        controller.close();
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  } catch (err) {
    return fromError(err);
  }
}
