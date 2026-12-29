import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { z } from 'zod';
import { stockControlsSchema, stockRequestSchema } from './stock-authority';

type Client = Pick<SupabaseClient<Database>, 'rpc'>;
export class StockAuthorityError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
function check(error: { code?: string; message?: string } | null) {
  if (error)
    throw new StockAuthorityError(
      error.code ?? 'unavailable',
      error.message ?? 'Stock reconciliation unavailable',
    );
}
export async function loadStockAuthorityControls(
  sb: Client,
  activationAvailable: boolean,
  after?: string,
) {
  const { data, error } = await sb.rpc('load_stock_authority_controls_v1', {
    ...(after ? { p_after: z.uuid().parse(after) } : {}),
  });
  check(error);
  return stockControlsSchema.parse({
    ...z.record(z.string(), z.unknown()).parse(data),
    activationAvailable,
  });
}
export async function saveStockAuthority(sb: Client, input: unknown) {
  const request = stockRequestSchema.parse(input);
  const response =
    request.operation === 'map'
      ? await sb.rpc('set_pos_product_mapping_v1', { p_input: request.input })
      : request.operation === 'receive'
        ? await sb.rpc('reconcile_source_receipt_v1', { p_input: request.input })
        : await sb.rpc('control_stock_authority_v1', { p_input: request.input });
  check(response.error);
  return response.data;
}
