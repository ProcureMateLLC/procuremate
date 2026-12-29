import { type NextRequest } from 'next/server';
import { csvResponse } from '@/lib/reports/csv';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';

const SAMPLE = [
  {
    display_name: 'Toothbrush',
    category: 'hygiene',
    quantity_on_hand: 50,
    reorder_point: 20,
    source: 'purchased',
  },
  {
    display_name: 'Bar Soap',
    category: 'hygiene',
    quantity_on_hand: 30,
    reorder_point: 10,
    source: 'purchased',
  },
  {
    display_name: 'Canned Soup',
    category: 'food',
    quantity_on_hand: 80,
    reorder_point: 24,
    source: 'purchased',
  },
];

export async function GET(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.standard,
    `import-template:${getClientIp(req)}`,
  );
  if (limited) return limited;
  return csvResponse(SAMPLE, 'inventory-import-template.csv');
}
