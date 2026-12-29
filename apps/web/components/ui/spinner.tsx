import * as React from 'react';
import { cn } from '@/lib/utils/cn';

/*
 * The app's one spinning indicator. Visual style lives in globals.css (`.pm-spinner`) — not the
 * (app)-scoped design.css, because the auth pages never load that file. This
 * component owns sizing and the accessibility contract.
 *
 * Accessibility: a bare spinning <div> is invisible to a screen reader, so the
 * spinner sits inside a `role="status"` region — a polite live region, which
 * announces without interrupting and re-announces when its content changes.
 * <Spinner> supplies an sr-only label; <SpinnerBlock> owns the region itself and
 * uses its visible label instead, so the text is not announced twice.
 *
 * Inside a button use `tone="oncolor"`: on an aqua or navy fill the default aqua
 * ring has almost no contrast against the background.
 */

const SIZES = {
  sm: 12,
  md: 16,
  lg: 24,
  xl: 32,
} as const;

export type SpinnerSize = keyof typeof SIZES;

/** `oncolor` follows currentColor — required on aqua/navy fills. */
export type SpinnerTone = 'aqua' | 'oncolor';

export function Spinner({
  size = 'md',
  tone = 'aqua',
  label = 'Loading',
  className,
}: {
  size?: SpinnerSize;
  /** `oncolor` follows currentColor — use on aqua/navy fills. */
  tone?: 'aqua' | 'oncolor';
  /**
   * Announced by screen readers. Pass the specific action when there is one
   * ("Saving changes") — it is more useful than a generic "Loading".
   */
  label?: string;
  className?: string;
}) {
  return (
    <span role="status" className={cn('inline-flex items-center', className)}>
      <span
        className={cn('pm-spinner', tone === 'oncolor' && 'is-oncolor')}
        style={{ ['--pm-spinner-size' as string]: `${SIZES[size]}px` }}
      />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/**
 * Centered spinner for a panel or route that has nothing to show yet. Prefer a
 * skeleton (`.pm-skel-block`) when the shape of the incoming content is known —
 * a skeleton that matches the layout reads as faster than a spinner does.
 */
export function SpinnerBlock({
  label = 'Loading',
  className,
}: {
  label?: string;
  className?: string;
}) {
  // One live region for the whole block: the label is already visible, so the
  // spinner must not also carry an sr-only copy or it is announced twice.
  return (
    <div
      role="status"
      className={cn('flex flex-col items-center justify-center gap-3 py-12', className)}
    >
      <span className="pm-spinner" style={{ ['--pm-spinner-size' as string]: '24px' }} />
      <p className="text-body-sm text-ink-3">{label}</p>
    </div>
  );
}
