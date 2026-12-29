import { NextResponse, type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { fail, ok } from '@/lib/api/respond';
import { logger } from '@/lib/logger';
import { getEnv } from '@/lib/env';
import { verifyUnsubscribeToken, type UnsubscribeCategory } from '@/lib/email/unsubscribe-token';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';

/**
 * PUBLIC, UNAUTHENTICATED email-unsubscribe endpoint (RFC 8058).
 *
 * A mail client calls this on the recipient's behalf, so there is no session and
 * no CSRF token — the signed token IS the authorization (it proves the URL came
 * from a message we sent this org). Rate-limited per IP via the webhook limiter.
 *
 *   - POST: RFC 8058 one-click. `List-Unsubscribe-Post: List-Unsubscribe=One-Click`
 *     makes Gmail/Apple Mail POST here; we verify + flip the pref off, 200 on ok.
 *   - GET: a human clicked the link; verify + flip, then render a branded
 *     confirmation page with a way back to re-enable.
 *
 * An invalid token never leaks a stack trace — it renders (GET) or returns
 * (POST) a graceful message. (Tokens are non-expiring by design — see
 * lib/email/unsubscribe-token.ts — so "expired" only appears in user-facing copy.)
 */

// The per-org notification pref columns one-click can flip. Literal keys (not
// `string`) so the typed Supabase `update()` accepts the built object.
type NotifyColumn =
  'notify_low_stock' | 'notify_camera_offline' | 'notify_daily_summary' | 'notify_review_queue';

// Which pref column a category silences — one per stream that actually sends
// mail. Record<UnsubscribeCategory, ...> keeps this exhaustive, so adding a
// category to the token module fails to compile until it is mapped here.
// `notify_review_queue` is deliberately absent: it drives the in-app bell, not
// email, so there is nothing for an unsubscribe link to turn off.
const CATEGORY_COLUMN: Record<UnsubscribeCategory, NotifyColumn> = {
  low_stock: 'notify_low_stock',
  camera_offline: 'notify_camera_offline',
  daily_summary: 'notify_daily_summary',
};

// What the switch turns off, for everyone at the organization. `notify_low_stock`
// also drives the bell and the Desktop banner, so that page says so.
const CATEGORY_RESULT: Record<UnsubscribeCategory, string> = {
  low_stock:
    'Low-stock alerts are now off for everyone in your organization: no emails, no bell ' +
    'notices and no Desktop banners.',
  camera_offline:
    'Your organization will no longer receive camera-offline alert emails from ProcureMate.',
  daily_summary: 'Your organization will no longer receive daily summary emails from ProcureMate.',
};

type ApplyResult =
  { status: 'ok'; category: UnsubscribeCategory } | { status: 'invalid' } | { status: 'error' };

async function applyUnsubscribe(token: string | null): Promise<ApplyResult> {
  const payload = verifyUnsubscribeToken(token);
  if (!payload) return { status: 'invalid' };

  const column = CATEGORY_COLUMN[payload.category];
  const update: Partial<Record<NotifyColumn, boolean>> = { [column]: false };

  const supabase = createServiceRoleClient();
  // Only a switch that is still on is turned off, so a repeat click (or a mail
  // client's repeat POST) changes nothing and says so by returning no row.
  const { data, error } = await supabase
    .from('organizations')
    .update(update)
    .eq('id', payload.orgId)
    .eq(column, true)
    .select('id');
  if (error) {
    // A genuine DB fault — log it, but never surface the raw message to the caller.
    logger.error('unsubscribe: failed to update prefs', { error });
    return { status: 'error' };
  }
  const flipped = (data ?? []).length > 0;
  logger.info('unsubscribe applied', { category: payload.category, flipped });
  // The alert switch just went off: clear everyone's low-stock rows rather than leave
  // them until the next count change. A repeat hit has nothing to clear.
  if (payload.category === 'low_stock' && flipped) scheduleLowStockRefresh(payload.orgId);
  return { status: 'ok', category: payload.category };
}

export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(rateLimiters.webhook, `unsubscribe:${getClientIp(req)}`);
  if (limited) return limited;

  const token = new URL(req.url).searchParams.get('token');
  const result = await applyUnsubscribe(token);
  if (result.status === 'ok') return ok({ unsubscribed: true, category: result.category });
  if (result.status === 'invalid') {
    return fail('Invalid or expired unsubscribe link', 400, 'invalid_token');
  }
  return fail('Could not process unsubscribe. Please try again.', 500, 'internal');
}

export async function GET(req: NextRequest) {
  const limited = await checkRateLimit(rateLimiters.webhook, `unsubscribe:${getClientIp(req)}`);
  if (limited) return limited;

  const token = new URL(req.url).searchParams.get('token');
  const result = await applyUnsubscribe(token);
  const appUrl = getEnv().NEXT_PUBLIC_APP_URL || '';
  const status = result.status === 'ok' ? 200 : result.status === 'invalid' ? 400 : 500;
  return new NextResponse(renderPage(result, appUrl), {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

/**
 * Minimal, branded confirmation page. This route lives outside the (app) shell so
 * design.css is not loaded here — like the transactional email HTML, styles are
 * inlined (brand tokens: aqua-deep #0b7d83, aqua-soft #eafeff, ink #222). No user
 * input is interpolated; `category` is a fixed enum and `appUrl` comes from env.
 */
function renderPage(result: ApplyResult, appUrl: string): string {
  const settingsUrl = `${appUrl}/settings/notifications`;
  const heading =
    result.status === 'ok'
      ? "You're unsubscribed"
      : result.status === 'invalid'
        ? 'This link is no longer valid'
        : 'Something went wrong';
  const body =
    result.status === 'ok'
      ? // Preferences are per-organization (not per-person), so be explicit that
        // this affects everyone at the org — it isn't a silent surprise. Only owners
        // and managers can change them (PATCH /api/org).
        `${CATEGORY_RESULT[result.category]} Changed your mind? An owner or manager can ` +
        `turn them back on any time in notification settings.`
      : result.status === 'invalid'
        ? 'This unsubscribe link is invalid or has already been used. You can manage every ' +
          'email preference from your notification settings.'
        : 'We could not update your preferences just now. Please try again in a moment, or ' +
          'manage them directly from your notification settings.';
  const cta = appUrl
    ? `<a href="${settingsUrl}" style="display:inline-block;margin-top:24px;padding:10px 18px;` +
      `background:#0b7d83;color:#fff;text-decoration:none;border-radius:10px;font-weight:600">` +
      `Manage notification settings</a>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${heading} · ProcureMate</title>
</head>
<body style="margin:0;background:#eafeff;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#222">
<div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box">
<div style="max-width:440px;width:100%;background:#fff;border:1px solid #d6f4f5;border-radius:16px;padding:32px;box-shadow:0 8px 30px rgba(11,125,131,0.08);text-align:center">
<div style="font-size:13px;font-weight:700;letter-spacing:0.04em;color:#0b7d83;text-transform:uppercase">ProcureMate</div>
<h1 style="margin:16px 0 8px;font-size:22px;line-height:1.3">${heading}</h1>
<p style="margin:0;font-size:15px;line-height:1.6;color:#717171">${body}</p>
${cta}
</div>
</div>
</body>
</html>`;
}
