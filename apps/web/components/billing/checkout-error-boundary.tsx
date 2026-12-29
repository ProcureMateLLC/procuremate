'use client';

import { Component, type ReactNode } from 'react';

/**
 * Guards the embedded Stripe checkout so a failure there (Stripe.js fails to
 * load, an unexpected throw inside <EmbeddedCheckout>, etc.) renders a friendly
 * fallback instead of crashing the whole /billing/locked page to blank. The
 * page's heading + plan copy live OUTSIDE this boundary, so they always show.
 */
export class CheckoutErrorBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { hasError: boolean }
> {
  override state = { hasError: false };

  static getDerivedStateFromError(): { hasError: true } {
    return { hasError: true };
  }

  override render(): ReactNode {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}
