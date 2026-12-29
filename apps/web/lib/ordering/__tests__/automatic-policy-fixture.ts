import { offerFixture, priceRequest } from '@/lib/pricing/__tests__/price-evidence-fixture';
import { automaticPolicyPeriodKey, type AutomaticPolicy } from '../automatic-policy';
import type { AutomaticEligibilityInput } from '../automatic-eligibility';

/** Synthetic limits and identities ONLY. Never imported by production code or seeded. */
export const policyIds = {
  org: '00000000-0000-4000-8000-000000000001',
  actor: '00000000-0000-4000-8000-000000000002',
  item: '00000000-0000-4000-8000-000000000003',
  product: '00000000-0000-4000-8000-000000000004',
  room: '00000000-0000-4000-8000-000000000005',
  destination: '00000000-0000-4000-8000-000000000006',
  connection: '00000000-0000-4000-8000-000000000007',
};
export function automaticPolicyFixture(): AutomaticPolicy {
  return {
    organizationId: policyIds.org,
    revision: 2,
    mode: 'automatic',
    updatedBy: policyIds.actor,
    updatedAt: '2026-10-26T11:00:00Z',
    authorizedBy: policyIds.actor,
    authorizedAt: '2026-10-26T11:00:00Z',
    bindings: { [policyIds.item]: 'a'.repeat(64) },
    config: {
      version: 'automatic-policy-v1',
      currency: 'USD',
      exponent: 2,
      perOrderLimitMinor: '3000',
      periodLimitMinor: '10000',
      timezone: 'America/New_York',
      reset: 'calendar_month',
      maxOrdersPerPeriod: 3,
      cooldownSeconds: 3600,
      maxStockAgeSeconds: 3600,
      maxQuoteAgeSeconds: 3600,
      maxAuthorityAgeSeconds: 60,
      maxExposureAgeSeconds: 30,
      rules: [
        {
          inventoryItemId: policyIds.item,
          productId: policyIds.product,
          roomId: policyIds.room,
          variant: '2m-black',
          baseUnit: 'each',
          condition: 'new',
          thresholdUnits: '5',
          targetUnits: '15',
          maxPacks: '2',
          allowedSellerIds: ['seller-fixture'],
          payerConnectionId: policyIds.connection,
          destinationId: policyIds.destination,
        },
      ],
    },
  };
}
export function automaticInputFixture() {
  const policy = automaticPolicyFixture(),
    asOf = priceRequest.asOf;
  const offer = offerFixture();
  Object.assign(offer, {
    organizationId: policyIds.org,
    productId: policyIds.product,
    destinationId: policyIds.destination,
  });
  const plan = structuredClone(priceRequest.plan!);
  if (plan.status !== 'dated') throw Error('fixture must be dated');
  Object.assign(plan, {
    buildingId: policyIds.destination,
    productKey: policyIds.product,
    daysUntilOrder: 0,
  });
  const input = {
    organizationId: policyIds.org,
    asOf,
    expectedRevision: 2,
    inventoryItemId: policyIds.item,
    policy,
    authority: {
      organizationId: policyIds.org,
      actorId: policyIds.actor,
      role: 'owner',
      active: true,
      policyRevision: 2,
      binding: 'a'.repeat(64),
      asOf,
    },
    stock: {
      snapshotId: 'stock-1',
      organizationId: policyIds.org,
      productId: policyIds.product,
      roomId: policyIds.room,
      variant: '2m-black',
      baseUnit: 'each',
      asOf,
      committed: true,
      complete: true,
      conflicts: [] as string[],
      onHand: '2',
      reservedUnits: '0',
      verdict: 'restock',
      cycleId: 'need-1',
      cycleState: 'open',
      incoming: [] as {
        id: string;
        cycleId: string | null;
        units: string | null;
        arrivalAt: string | null;
        state: string;
      }[],
    },
    exposure: {
      snapshotId: 'exposure-1',
      organizationId: policyIds.org,
      asOf,
      periodKey: automaticPolicyPeriodKey(policyIds.org, policy.config, asOf),
      policyRevision: 2,
      complete: true,
      includesPriorPolicyExposure: true,
      committedMinor: '0',
      reservedMinor: '0',
      unknownExposureBounded: true,
      ordersInPeriod: 0,
      lastOrderAt: null as string | null,
    },
    offer,
    executionQuote: {
      evidenceId: 'ceiling-1',
      offerId: offer.offerId,
      organizationId: policyIds.org,
      providerGeneration: 'fixture-only',
      payerConnectionId: policyIds.connection,
      binding: 'a'.repeat(64),
      packs: '2',
      maximumExposureMinor: '2600',
      currency: 'USD',
      exponent: 2,
      allCostsBounded: true,
      expiresAt: '2026-10-26T12:15:00Z',
    },
    plan,
    planStockSnapshotId: 'stock-1',
  } satisfies AutomaticEligibilityInput;
  return input;
}
