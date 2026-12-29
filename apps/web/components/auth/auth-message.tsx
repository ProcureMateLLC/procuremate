import { AlertCircle, MailCheck } from 'lucide-react';

/**
 * Inline feedback for auth forms. `error` renders a soft-danger callout;
 * `info` (e.g. "check your email") renders a calm aqua-tinted note. Both share
 * a rounded, icon-led layout so feedback never looks like raw red text.
 */
export function AuthMessage({ error, info }: { error?: string | null; info?: string | null }) {
  if (error) {
    return (
      <p className="flex items-start gap-2 rounded-md border border-danger/20 bg-danger-soft px-3 py-2.5 text-body-sm text-danger">
        <AlertCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
        <span>{error}</span>
      </p>
    );
  }
  if (info) {
    return (
      <p className="flex items-start gap-2 rounded-md border border-aqua/30 bg-aqua-soft px-3 py-2.5 text-body-sm text-navy">
        <MailCheck aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-green" />
        <span>{info}</span>
      </p>
    );
  }
  return null;
}
