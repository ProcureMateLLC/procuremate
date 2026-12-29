import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  ChatAttachmentRef,
  ConfirmInvoiceLine,
  FileAction,
  ParsedItem,
  WriteProposal,
} from '@/lib/chat/types';
import { executableActions } from '@/lib/chat/file-actions';
import { ToolError } from '@/lib/chat/sanitize';
import { logger } from '@/lib/logger';

/** What Claude returns from the propose-file-actions tool after reading the file. */
export const fileIntakeInput = z.object({
  detected: z.enum(['invoice', 'receipt', 'inventory', 'unknown']),
  vendorName: z.string().optional(),
  date: z.string().optional(),
  total: z.number().nullable().optional(),
  lines: z
    .array(
      z.object({
        description: z.string(),
        quantity: z.number(),
        unit_price: z.number().nullable().optional(),
        amount: z.number().nullable().optional(),
      }),
    )
    .optional(),
  items: z.array(z.object({ name: z.string(), quantity: z.number(), unit: z.string() })).optional(),
});
export type FileIntakeInput = z.infer<typeof fileIntakeInput>;

type FileIntakeProposal = Extract<WriteProposal, { tool: 'file-intake' }>;

export function buildFileIntakeProposal(
  attachment: ChatAttachmentRef,
  input: FileIntakeInput,
): FileIntakeProposal {
  const lines: ConfirmInvoiceLine[] | null = input.lines?.length
    ? input.lines.map((l) => ({
        inventoryItemId: '',
        displayName: l.description,
        quantity: l.quantity,
        unitPrice: l.unit_price ?? null,
      }))
    : null;

  const receiptish = input.detected === 'invoice' || input.detected === 'receipt';
  const hasItems = (lines?.length ?? 0) > 0 || (input.items?.length ?? 0) > 0;

  let available: FileAction[] = ['ignore'];
  let suggested: FileAction[] = [];
  if (receiptish) {
    available = ['create-invoice', 'save-receipt', 'add-inventory', 'ignore'];
    suggested = input.detected === 'receipt' ? ['save-receipt'] : ['create-invoice'];
  } else if (input.detected === 'inventory' && hasItems) {
    available = ['add-inventory', 'ignore'];
    suggested = ['add-inventory'];
  }

  const items: ParsedItem[] | undefined = input.items?.map((i) => ({
    name: i.name,
    quantity: i.quantity,
    unit: i.unit,
  }));

  return {
    tool: 'file-intake',
    attachment,
    detected: input.detected,
    summary: {
      vendorName: input.vendorName,
      date: input.date,
      total: input.total ?? null,
      lineItemCount: lines?.length ?? input.items?.length ?? 0,
      items,
    },
    lines,
    available,
    suggested,
  };
}

export interface FileIntakeConfirmResult {
  invoiceId: string | null;
  appliedInventory: boolean;
}

export async function confirmFileIntake(
  supabase: SupabaseClient,
  serviceClient: SupabaseClient,
  organizationId: string,
  userId: string,
  vertical: string,
  proposal: FileIntakeProposal,
  selected: FileAction[],
  roomId: string | null = null,
): Promise<FileIntakeConfirmResult> {
  // Never trust the client: only honor actions the proposal actually offered
  // (e.g. an 'unknown' file offers only 'ignore'). Re-normalization of the
  // XOR/exclusivity rules happens inside executableActions.
  const allowed = selected.filter((a) => proposal.available.includes(a));
  const plan = executableActions(allowed);
  let invoiceId: string | null = null;
  let appliedInventory = false;

  // Apply inventory FIRST, then write the invoice/receipt row. The two writes
  // aren't transactional, so ordering matters: if inventory fails we throw
  // before any invoices row exists (clean failure, no orphan). The invoice row
  // is then written 'approved' to record that inventory was already applied —
  // which also blocks a later review-page approval from re-applying the same
  // lines and double-counting.
  if (plan.applyInventory) {
    const items: ParsedItem[] =
      proposal.summary.items ??
      (proposal.lines ?? []).map((l) => ({
        name: l.displayName,
        quantity: l.quantity,
        unit: 'unit',
      }));
    if (items.length) {
      // Room is required for file adds too (PM-168) — the card collects it and
      // the server refuses to stock items without a confirmed room.
      if (!roomId) {
        throw new ToolError('invalid input', 'pick a room for the items before confirming');
      }
      const { confirmAddInventory, resolveConfirmedRoom } = await import('@/lib/chat/tools/writes');
      const room = await resolveConfirmedRoom(supabase, organizationId, roomId);
      if (!room) {
        throw new ToolError('invalid input', 'that room does not exist in this workspace');
      }

      await confirmAddInventory(supabase, serviceClient, organizationId, vertical, {
        tool: 'add-inventory',
        items,
        roomId: room.roomId,
        roomName: room.roomName,
      });
      appliedInventory = true;
    }
  }

  if (plan.writeInvoiceKind) {
    const fileUrl = await copyToInvoicesBucket(supabase, organizationId, proposal.attachment);
    const { data, error } = await supabase
      .from('invoices')
      .insert({
        organization_id: organizationId,
        uploaded_by: userId,
        kind: plan.writeInvoiceKind,
        vendor_name: proposal.summary.vendorName ?? 'Unknown vendor',
        invoice_date: proposal.summary.date ?? new Date().toISOString().slice(0, 10),
        total_amount: proposal.summary.total ?? null,
        file_url: fileUrl,
        ocr_status: 'complete' as const,
        // 'approved' when inventory was applied above (receipts, and
        // create-invoice + add-inventory); a create-invoice on its own stays
        // 'pending' for line-item review → inventory is applied there instead.
        review_status: plan.applyInventory ? 'approved' : 'pending',
        parsed_lines: (proposal.lines ?? []).map((l) => ({
          description: l.displayName,
          quantity: l.quantity,
          unit_price: l.unitPrice,
          amount: l.unitPrice != null ? l.unitPrice * l.quantity : null,
        })),
        extracted_at: new Date().toISOString(),
      })
      .select('id')
      .single();
    if (error) throw new Error(error.message);
    invoiceId = data.id;
  }

  // appliedInventory reflects whether inventory was ACTUALLY applied (there were
  // items to add) — not merely that the plan called for it — so the confirm
  // receipt doesn't claim "updated inventory" when there was nothing to add.
  return { invoiceId, appliedInventory };
}

async function copyToInvoicesBucket(
  supabase: SupabaseClient,
  organizationId: string,
  attachment: ChatAttachmentRef,
): Promise<string | null> {
  const dl = await supabase.storage.from('chat-attachments').download(attachment.path);
  if (dl.error ?? !dl.data) {
    // The original is already persisted in chat-attachments, so this only means
    // the invoice row won't carry its own file_url — log at error so a chronic
    // copy failure is observable rather than silently leaving invoices file-less.
    logger.error('file-intake: could not download chat attachment to copy', {
      path: attachment.path,
      error: dl.error?.message,
    });
    return null;
  }
  const bytes = Buffer.from(await dl.data.arrayBuffer());
  const dest = `org/${organizationId}/${attachment.path.split('/').pop()}`;
  const up = await supabase.storage
    .from('invoices')
    .upload(dest, bytes, { contentType: attachment.mime, upsert: false });
  if (up.error) {
    logger.error('file-intake: could not copy attachment into invoices bucket', {
      dest,
      error: up.error.message,
    });
    return null;
  }
  const signed = await supabase.storage.from('invoices').createSignedUrl(dest, 60 * 60 * 24 * 30);
  return signed.data?.signedUrl ?? null;
}
