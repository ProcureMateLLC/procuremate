import { getEnv } from '@/lib/env';

export type EmailFooterKind = 'notification' | 'transactional';

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );
}

/**
 * Shared footer. Operational notifications carry a preference link and physical
 * address; transactional/security mail carries a real support path without
 * implying that an account-critical message can be unsubscribed from.
 */
export function emailFooter(
  appUrl: string,
  kind: EmailFooterKind = 'transactional',
): { html: string; text: string } {
  const address = getEnv().COMPANY_POSTAL_ADDRESS?.trim();
  const prefsUrl = `${appUrl}/settings/notifications`;
  const notificationLine =
    kind === 'notification'
      ? `<div style="margin-top:6px">You received this operational alert because email notifications are enabled for your workspace. <a href="${prefsUrl}" style="color:#0b7d83;text-decoration:underline">Manage notification settings</a>.</div>`
      : `<div style="margin-top:6px">Need help? Reply to this email or contact <a href="mailto:support@procuremateai.com" style="color:#0b7d83;text-decoration:underline">support@procuremateai.com</a>.</div>`;
  const html =
    `<hr style="border:0;border-top:1px solid #dfe7ea;margin:28px 0 16px" />` +
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#687381;line-height:18px">` +
    `<div style="font-weight:700;color:#425064">ProcureMate</div>` +
    (address ? `<div>${escapeHtml(address)}</div>` : '') +
    notificationLine +
    `</div>`;
  const text =
    `\n\n—\nProcureMate` +
    (address ? `\n${address}` : '') +
    (kind === 'notification'
      ? `\nManage notification settings: ${prefsUrl}`
      : `\nNeed help? Reply to this email or contact support@procuremateai.com.`);
  return { html, text };
}
