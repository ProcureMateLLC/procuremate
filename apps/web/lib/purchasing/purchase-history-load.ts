import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import type { ZodType } from 'zod';
import { fail, fromRpcError } from '@/lib/api/respond';
import {
  explainPurchaseHistory,
  purchaseHistoryBatchSchema,
  purchaseHistoryCommandSchema,
  purchaseHistoryPageSchema,
  purchaseHistoryQuerySchema,
  purchaseHistoryStartSchema,
} from './purchase-history';

type Client = Pick<SupabaseClient<Database>, 'rpc'>;
function readResponse<T>(schema: ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new Error('Incomplete purchase history response');
  return result.data;
}
function historyFailure(error: { code: string; message: string }) {
  if (error.code === 'P0002') return fail('History run unavailable', 404, 'not_found');
  if (error.code === '42501')
    return fail('Purchase history permission required', 403, 'capability');
  if (error.code === '22023')
    return fail('Check the history run, cursor and batch size.', 422, 'invalid');
  return fromRpcError(error);
}
export async function loadPurchaseHistory(client: Client, input: unknown) {
  const query = purchaseHistoryQuerySchema.parse(input);
  const { data, error } = await client.rpc('load_purchase_history_v1', {
    ...(query.runId ? { p_run: query.runId } : {}),
    ...(query.after ? { p_after: query.after } : {}),
    p_limit: query.limit,
  });
  if (error) return { ok: false as const, response: historyFailure(error) };
  const page = readResponse(purchaseHistoryPageSchema, data);
  if (
    page.runId !== (query.runId ?? null) ||
    (query.after && page.entries.some((entry) => entry.key <= query.after!))
  )
    throw new Error('History read returned a different run or repeated cursor');
  return { ok: true as const, data: { ...page, comparison: explainPurchaseHistory(page) } };
}

export async function processPurchaseHistory(client: Client, input: unknown) {
  const command = purchaseHistoryCommandSchema.parse(input);
  const result =
    command.action === 'start'
      ? await client.rpc('start_purchase_history_v1', { p_run: command.runId })
      : await client.rpc('process_purchase_history_v1', {
          p_run: command.runId,
          p_batch: command.batchId,
          p_limit: command.limit,
        });
  if (result.error) {
    if (result.error.code === '23505')
      return {
        ok: false as const,
        response: fail(
          'This history batch was already submitted with different parameters.',
          409,
          'conflict',
        ),
      };
    return { ok: false as const, response: historyFailure(result.error) };
  }
  const receipt =
    command.action === 'start'
      ? readResponse(purchaseHistoryStartSchema, result.data)
      : readResponse(purchaseHistoryBatchSchema, result.data);
  if (
    receipt.runId !== command.runId ||
    (command.action === 'process' &&
      (!('batchId' in receipt) || receipt.batchId !== command.batchId))
  )
    throw new Error('History processing returned a different receipt');
  return { ok: true as const, data: receipt };
}
