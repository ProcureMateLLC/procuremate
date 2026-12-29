import type { MobileReportsPage } from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

export const mobileReportKeySchema = z.enum(['usage', 'savings', 'spend', 'suppliers']);

export const mobileReportsPageSchema: z.ZodType<MobileReportsPage> = z
  .object({
    summary: z.string(),
    cards: z.array(
      z
        .object({
          key: mobileReportKeySchema,
          title: z.string().min(1),
          metric: z.string().min(1),
          unit: z.string().nullable(),
          series: z.array(z.number().finite()),
          seriesKind: z.enum(['line', 'bar', 'area']),
          trend: z.enum(['up', 'down', 'flat']),
          deltaLabel: z.string().nullable(),
          deltaTone: z.enum(['positive', 'warning', 'aqua', 'violet', 'neutral']),
          takeaway: z.string().min(1),
          accent: z.enum(['aqua', 'teal', 'violet']),
        })
        .strict(),
    ),
    truncated: z.boolean(),
  })
  .strict();

export function loadReports({
  client = defaultReportsClient,
  signal,
}: MobileReadOptions = {}): Promise<MobileReportsPage> {
  return client.get('/api/mobile/reports', mobileReportsPageSchema, { signal });
}

const defaultReportsClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};
