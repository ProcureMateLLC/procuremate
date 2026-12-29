import { fail } from '@/lib/api/respond';

/**
 * The one gate every Vercel-cron route sits behind. Vercel sends
 * `Authorization: Bearer <CRON_SECRET>`; a missing secret is a deployment fault
 * (500, so the cron shows as failed rather than silently unauthorized), a wrong
 * one is 401. Returns the response to send, or null when the caller may proceed.
 */
export function requireCronSecret(req: Request): Response | null {
  const expected = process.env.CRON_SECRET;
  if (!expected) return fail('Server not configured (CRON_SECRET)', 500);
  if (req.headers.get('authorization') !== `Bearer ${expected}`) return fail('Unauthorized', 401);
  return null;
}
