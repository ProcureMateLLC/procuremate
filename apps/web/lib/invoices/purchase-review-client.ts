import { z } from 'zod';
import { extractInvoiceFile } from './upload-client';
import { financialTargetsSchema, type ReviewFinancialTarget } from './purchase-review-financial';
import {
  reviewContextSchema,
  reviewDraftSchema,
  reviewListSchema,
  type ReviewRequest,
} from './purchase-review';
async function request(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(path, { ...init, cache: 'no-store' });
  const body = (await response.json()) as {
    ok?: boolean;
    data?: unknown;
    error?: { message?: string };
  };
  if (!response.ok || body.ok !== true)
    throw new Error(body.error?.message ?? 'Review could not be saved. Please try again.');
  return body.data;
}
export const purchaseReviewApi = {
  extract: extractInvoiceFile,
  targets: async (
    id: string,
    kind: ReviewFinancialTarget['measureKind'],
    query = '',
    after?: string,
    ids?: string[],
  ) => {
    z.uuid().parse(id);
    const params = new URLSearchParams({ id, targetKind: kind, query });
    if (after) params.set('after', after);
    if (ids) params.set('targetIds', z.array(z.uuid()).min(1).max(100).parse(ids).join(','));
    return financialTargetsSchema.parse(await request(`/api/buy/purchase-review?${params}`));
  },
  list: async (after?: string) => {
    return reviewListSchema.parse(
      await request(
        '/api/buy/purchase-review' + (after ? `?after=${encodeURIComponent(after)}` : ''),
      ),
    );
  },
  load: async (id: string, query = '') => {
    z.uuid().parse(id);
    return reviewContextSchema.parse(
      await request(`/api/buy/purchase-review?id=${id}&query=${encodeURIComponent(query)}`),
    );
  },
  write: async (input: ReviewRequest) => {
    return reviewDraftSchema.parse(
      await request('/api/buy/purchase-review', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }),
    );
  },
};
export type PurchaseReviewApi = typeof purchaseReviewApi;
