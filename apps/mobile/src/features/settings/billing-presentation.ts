import type { Billing } from '../../lib/api/billing';

export const billingStatusLabels: Record<Billing['status'], string> = {
  trialing: 'Free trial',
  active: 'Active',
  past_due: 'Payment overdue',
  canceled: 'Canceled',
  locked: 'Payment needed',
};

export function billingPlanLabel(data: Billing): string {
  return data.details ? `${data.details.planName} plan` : 'Your workspace plan';
}
