import { aiUsagePercent, aiUsageResetAt, aiUsageSchema, loadAiUsage } from '../ai-usage';
import { formatArgusTokens } from '@procuremate/shared-types';

const usage = {
  included_micros: 10_000_000,
  included_used_micros: 4_300_000,
  available_micros: 5_700_000,
  pct_used: 43,
  blocked: false,
  period_start: '2026-08-01T00:00:00.000Z',
};

it('parses the AI credit response exactly', () => {
  expect(aiUsageSchema.parse(usage)).toEqual(usage);
  expect(aiUsagePercent(usage)).toBe(43);
  expect(aiUsageResetAt(usage.period_start).toISOString()).toBe('2026-09-01T00:00:00.000Z');
});

it('takes the percentage from the server rather than recomputing it', () => {
  // The server owns the meter: included spend is only one of two buckets, so a
  // client-side used/cap would disagree once purchased credit is in play.
  expect(aiUsagePercent({ ...usage, pct_used: 87, included_used_micros: 0 })).toBe(87);
});

it('clamps a percentage that arrives outside the meter range', () => {
  expect(aiUsagePercent({ ...usage, pct_used: 100 })).toBe(100);
  expect(aiUsagePercent({ ...usage, pct_used: 0 })).toBe(0);
});

it.each([
  [0, '0'],
  [10_000_000, '1,000'],
  [30_000_000, '3,000'],
  [4_300_000, '430'],
  [1_234, '0.12'],
  [-5, '0'],
])('renders %d micros as %s', (micros, expected) => {
  expect(formatArgusTokens(micros)).toBe(expected);
});

it('loads the exact AI usage endpoint through the authorized client', async () => {
  const get = jest.fn().mockResolvedValue(usage);
  await expect(loadAiUsage({ client: { get } })).resolves.toEqual(usage);
  expect(get).toHaveBeenCalledWith('/api/ai-usage', aiUsageSchema, { signal: undefined });
});

it.each([
  { ...usage, included_micros: -1 },
  { ...usage, included_used_micros: 1.5 },
  { ...usage, pct_used: 101 },
  { ...usage, blocked: 'yes' },
  { ...usage, period_start: 'not-a-date' },
  { ...usage, extra: true },
])('rejects an incompatible AI usage response %#', (value) => {
  expect(aiUsageSchema.safeParse(value).success).toBe(false);
});
