'use client';

import * as React from 'react';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';

/*
 * Branded tooltip for icon-only controls (close, toggles, steppers, …).
 *
 * Self-contained: it carries its own Tooltip.Provider, so it drops in anywhere
 * — authed app, auth, marketing — with no root wiring. The trigger is rendered
 * `asChild`, so it adds NO wrapper DOM and has zero layout impact on the control
 * it wraps.
 *
 *   <Tooltip label="Close">
 *     <button aria-label="Close">✕</button>
 *   </Tooltip>
 *
 * `label` is the hint text — typically the same string as the control's
 * aria-label, which stays the accessible name (the tooltip is a supplementary
 * description via Radix's aria-describedby). An empty label renders the child
 * alone, so callers can pass a value unconditionally.
 */

interface TooltipProps {
  /** Hint text shown on hover/focus. Empty string renders the child with no tooltip. */
  label: string;
  /** The trigger — a single focusable element (e.g. a button). */
  children: React.ReactNode;
  /** Preferred side; Radix flips it automatically near a viewport edge. */
  side?: 'top' | 'right' | 'bottom' | 'left';
}

export function Tooltip({ label, children, side = 'top' }: TooltipProps) {
  if (!label) return <>{children}</>;

  return (
    <TooltipPrimitive.Provider delayDuration={300}>
      <TooltipPrimitive.Root>
        <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content className="pm-tooltip" side={side} sideOffset={6}>
            {label}
            <TooltipPrimitive.Arrow className="pm-tooltip-arrow" />
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}
