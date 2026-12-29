import { emailFooter, type EmailFooterKind } from '@/lib/email/footer';

const BRAND = {
  navy: '#061a45',
  ink: '#222222',
  muted: '#5f6877',
  aqua: '#6ff1f4',
  aquaSoft: '#eafeff',
  aquaDeep: '#0b7d83',
  line: '#dfe7ea',
  canvas: '#f3f7f8',
  white: '#ffffff',
} as const;

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) =>
    character === '&'
      ? '&amp;'
      : character === '<'
        ? '&lt;'
        : character === '>'
          ? '&gt;'
          : character === '"'
            ? '&quot;'
            : '&#39;',
  );
}

export function emailButton(href: string, label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 20px">
    <tr>
      <td bgcolor="${BRAND.navy}" style="border-radius:10px">
        <a href="${escapeHtml(href)}" style="display:inline-block;box-sizing:border-box;padding:14px 22px;border:1px solid ${BRAND.navy};border-radius:10px;background:${BRAND.navy};color:${BRAND.white};font-family:Arial,sans-serif;font-size:15px;font-weight:700;line-height:20px;text-decoration:none">${escapeHtml(label)}</a>
      </td>
    </tr>
  </table>`;
}

export function emailCallout(
  bodyHtml: string,
  tone: 'aqua' | 'neutral' | 'warning' = 'aqua',
): string {
  const colors =
    tone === 'warning'
      ? { background: '#fff8e6', border: '#e8b84a' }
      : tone === 'neutral'
        ? { background: '#f6f8f9', border: '#cbd5db' }
        : { background: BRAND.aquaSoft, border: BRAND.aquaDeep };
  return `<div style="margin:20px 0;padding:16px 18px;border-left:4px solid ${colors.border};border-radius:8px;background:${colors.background};color:${BRAND.ink};font-size:15px;line-height:23px">${bodyHtml}</div>`;
}

export function emailShell(opts: {
  appUrl: string;
  title: string;
  preview: string;
  eyebrow?: string;
  bodyHtml: string;
  footerKind?: EmailFooterKind;
}): string {
  const appUrl = opts.appUrl.replace(/\/$/, '');
  const footer = emailFooter(appUrl, opts.footerKind ?? 'transactional');
  const logoUrl = `${appUrl}/brand/wordmark-ai-navy.png`;
  const eyebrow = opts.eyebrow
    ? `<p style="margin:0 0 10px;color:${BRAND.aquaDeep};font-size:12px;font-weight:700;letter-spacing:1.2px;line-height:18px;text-transform:uppercase">${escapeHtml(opts.eyebrow)}</p>`
    : '';

  return `<!doctype html>
<html lang="en" dir="ltr">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <meta name="x-apple-disable-message-reformatting" />
    <title>${escapeHtml(opts.title)}</title>
  </head>
  <body style="margin:0;padding:0;background:${BRAND.canvas};color:${BRAND.ink}">
    <div lang="en" dir="ltr" style="background:${BRAND.canvas};color:${BRAND.ink}">
      <div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;color:transparent">${escapeHtml(opts.preview)}</div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background:${BRAND.canvas}">
        <tr>
          <td align="center" style="padding:28px 12px">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;border:1px solid ${BRAND.line};border-radius:16px;background:${BRAND.white};overflow:hidden">
              <tr><td height="6" style="height:6px;background:${BRAND.aqua};font-size:0;line-height:0">&nbsp;</td></tr>
              <tr>
                <td style="padding:28px 34px 22px">
                  <a href="${escapeHtml(appUrl)}" style="display:inline-block;text-decoration:none">
                    <img src="${escapeHtml(logoUrl)}" width="190" alt="Open ProcureMate" style="display:block;width:190px;max-width:100%;height:auto;border:0" />
                  </a>
                </td>
              </tr>
              <tr>
                <td class="pm-email" style="padding:0 34px 34px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:25px;color:${BRAND.ink}">
                  ${eyebrow}
                  <h1 style="margin:0 0 16px;color:${BRAND.navy};font-size:28px;font-weight:750;letter-spacing:-0.5px;line-height:35px">${escapeHtml(opts.title)}</h1>
                  ${opts.bodyHtml}
                  ${footer.html}
                </td>
              </tr>
            </table>
            <p style="margin:16px 0 0;color:${BRAND.muted};font-family:Arial,Helvetica,sans-serif;font-size:11px;line-height:17px">Operational visibility, without the busywork.</p>
          </td>
        </tr>
      </table>
    </div>
  </body>
</html>`;
}
