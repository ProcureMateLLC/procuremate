// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function template(name: 'confirmation' | 'magic_link' | 'recovery'): string {
  return readFileSync(
    new URL(`../../../../../supabase/templates/${name}.html`, import.meta.url),
    'utf8',
  );
}

describe('Supabase auth email templates', () => {
  it.each(['confirmation', 'magic_link', 'recovery'] as const)(
    '%s uses the branded, accessible email shell',
    (name) => {
      const html = template(name);
      expect(html).toContain('<!doctype html>');
      expect(html).toContain('<html lang="en" dir="ltr">');
      expect(html).toContain('{{ .SiteURL }}/brand/wordmark-ai-navy.png');
      expect(html).toContain('alt="Open ProcureMate"');
      expect(html.match(/<h1\b/g)).toHaveLength(1);
      expect(html).toContain('support@procuremateai.com');
    },
  );

  it.each(['confirmation', 'magic_link', 'recovery'] as const)(
    '%s keeps the primary auth link on the ProcureMate origin',
    (name) => {
      const html = template(name);
      expect(html).toContain('href="{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}');
      expect(html).not.toContain('href="{{ .ConfirmationURL }}"');
    },
  );

  it('routes password recovery to the new-password form', () => {
    const html = template('recovery');
    expect(html).toContain('type=recovery&amp;next=/auth/reset');
    expect(html).toContain('Choose a new password');
  });

  it('preserves the invite destination for magic-link sign-in', () => {
    expect(template('magic_link')).toContain('redirect_to={{ .RedirectTo }}');
  });
});
