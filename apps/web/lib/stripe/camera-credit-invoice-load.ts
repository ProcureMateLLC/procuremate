import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { logger } from '@/lib/logger';
import { cameraCreditFromInvoice, type PaidCameraCredit } from './camera-credit-invoice';
import { configuredPlanPrices } from './plan-subscription';

/** Called only after the webhook verifies the current subscription and tenant. */
export async function syncPaidInvoiceCameraCredit(
  sb: SupabaseClient<Database>,
  stripe: Stripe,
  organizationId: string,
  invoice: Stripe.Invoice,
  subscription: Stripe.Subscription,
): Promise<void> {
  if (invoice.status !== 'paid' || subscription.status !== 'active') return;
  const lines: Stripe.InvoiceLineItem[] = [];
  // invoice.lines can be truncated. Stripe's iterator fetches every page.
  for await (const line of stripe.invoices.listLineItems(invoice.id, { limit: 100 }))
    lines.push(line);
  let credit: PaidCameraCredit | null;
  try {
    credit = cameraCreditFromInvoice(invoice, lines, subscription, configuredPlanPrices());
  } catch (error) {
    // Keep provider payloads and error details out of this diagnostic. Rethrow so
    // Stripe retries the unfinished event rather than silently dropping credit.
    logger.error('stripe webhook: paid camera credit invoice could not be parsed', {
      organizationId,
      invoiceId: invoice.id,
      subscriptionId: subscription.id,
    });
    throw error;
  }
  if (!credit) return;
  const { error } = await sb.rpc('sync_paid_camera_credit', {
    p_organization_id: organizationId,
    p_subscription_id: credit.subscriptionId,
    p_invoice_id: credit.invoiceId,
    p_plan: credit.plan,
    p_extra_cameras: credit.extraCameras,
    p_period_start: credit.periodStart,
    p_period_end: credit.periodEnd,
  });
  if (error) throw new Error('Could not synchronize paid camera credit');
}
