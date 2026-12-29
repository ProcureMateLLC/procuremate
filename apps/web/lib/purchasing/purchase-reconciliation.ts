import {
  assertMinor,
  assertMoney,
  type PurchaseFactV1,
  type PurchaseFactAllocationV1,
  type PurchaseReconciliationV1,
} from '@procuremate/shared-types';

/** Reconcile one fully loaded currency group. Missing facts are an error, never zero. */
export function reconcilePurchaseFacts(
  facts: readonly PurchaseFactV1[],
  allocations: readonly PurchaseFactAllocationV1[],
): PurchaseReconciliationV1 {
  const first = facts[0];
  if (!first) throw new Error('No financial facts available');
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  if (byId.size !== facts.length) throw new Error('Duplicate financial fact');
  const basis = facts.find((fact) => fact.amountBasis !== 'cash')?.amountBasis ?? null;
  const rootOf = (id: string): string => {
    const seen = new Set<string>();
    let current = id;
    for (;;) {
      if (seen.has(current)) throw new Error('Cyclic financial amendment');
      seen.add(current);
      const fact = byId.get(current);
      if (!fact) throw new Error('Original fact unavailable');
      if (!fact.originalEventId) return current;
      current = fact.originalEventId;
    }
  };
  for (const fact of facts) {
    assertMoney(fact);
    rootOf(fact.id);
    if (
      ['cash_settlement', 'cash_refund'].includes(fact.measureKind) !==
        (fact.amountBasis === 'cash') ||
      (fact.amountBasis !== 'cash' && fact.amountBasis !== basis)
    )
      throw new Error('Conflicting amount basis');
    if (fact.currency !== first.currency || fact.exponent !== first.exponent)
      throw new Error('Currency conversion or conflicting precision is not supported');
    if (fact.originalEventId) {
      const original = byId.get(fact.originalEventId);
      const expected =
        fact.measureKind === 'supplier_credit'
          ? 'verified_purchase'
          : fact.measureKind === 'cash_refund'
            ? 'cash_settlement'
            : fact.measureKind;
      if (original?.measureKind !== expected) throw new Error('Original fact unavailable');
    }
    if (['supplier_credit', 'cash_refund'].includes(fact.measureKind)) {
      if (!fact.originalEventId || BigInt(fact.amountMinor) > 0n)
        throw new Error('Invalid credit or refund');
    } else if (BigInt(fact.amountMinor) < 0n && !fact.originalEventId)
      throw new Error('Unlinked amendment');
  }
  const outgoing = new Map<string, bigint>();
  const orderApplied = new Map<string, bigint>();
  const paidApplied = new Map<string, bigint>();
  const refundApplied = new Map<string, bigint>();
  const reversedFulfillment = new Map<string, bigint>();
  const ids = new Set<string>();
  let paid = 0n;
  for (const allocation of allocations) {
    const amount = assertMinor(allocation.amountMinor);
    if (ids.has(allocation.id)) throw new Error('Duplicate allocation');
    ids.add(allocation.id);
    const source = byId.get(allocation.sourceEventId);
    const target = byId.get(allocation.targetEventId);
    if (!source || !target) throw new Error('Allocation fact unavailable');
    const fulfillment =
      source.measureKind === 'verified_purchase' && target.measureKind === 'order_commitment';
    const payment =
      ['cash_settlement', 'cash_refund'].includes(source.measureKind) &&
      target.measureKind === 'verified_purchase';
    if (
      (!fulfillment && !payment) ||
      target.originalEventId ||
      (payment && target.amountBasis !== 'gross')
    )
      throw new Error('Invalid financial allocation kind');
    if (amount === 0n || amount * BigInt(source.amountMinor) <= 0n)
      throw new Error('Invalid allocation sign');
    const total = (outgoing.get(source.id) ?? 0n) + amount;
    if (total * total > BigInt(source.amountMinor) ** 2n)
      throw new Error('Allocation exceeds source amount');
    outgoing.set(source.id, total);
    if (fulfillment) {
      orderApplied.set(target.id, (orderApplied.get(target.id) ?? 0n) + amount);
      const key = `${amount < 0n ? source.originalEventId : source.id}:${target.id}`;
      reversedFulfillment.set(key, (reversedFulfillment.get(key) ?? 0n) + amount);
    } else {
      paid += amount;
      paidApplied.set(target.id, (paidApplied.get(target.id) ?? 0n) + amount);
      const originalPayment = amount < 0n ? source.originalEventId : source.id;
      const key = `${originalPayment}:${target.id}`;
      refundApplied.set(key, (refundApplied.get(key) ?? 0n) + amount);
    }
  }
  const totalOf = (kind: PurchaseFactV1['measureKind']) =>
    facts
      .filter((fact) => fact.measureKind === kind)
      .reduce((sum, fact) => sum + BigInt(fact.amountMinor), 0n);
  const purchased = totalOf('verified_purchase');
  const credited = totalOf('supplier_credit');
  const committed = totalOf('order_commitment');
  // Amendments reduce the order's remaining obligation. Credits are not a new order.
  const obligations = new Map<string, bigint>();
  for (const fact of facts.filter((entry) => entry.measureKind === 'order_commitment')) {
    const root = rootOf(fact.id);
    obligations.set(root, (obligations.get(root) ?? 0n) + BigInt(fact.amountMinor));
  }
  for (const [id, amount] of orderApplied) {
    const root = rootOf(id);
    obligations.set(root, (obligations.get(root) ?? 0n) - amount);
  }
  if ([...obligations.values()].some((amount) => amount < 0n))
    throw new Error('Allocation exceeds remaining commitment');
  for (const [id, amount] of paidApplied) {
    const target = byId.get(id);
    if (!target || amount < 0n || amount > BigInt(target.amountMinor))
      throw new Error('Allocation exceeds remaining target amount');
  }
  if ([...refundApplied.values()].some((amount) => amount < 0n))
    throw new Error('Refund exceeds allocated original payment');
  if ([...reversedFulfillment.values()].some((amount) => amount < 0n))
    throw new Error('Reversal exceeds original purchase allocation');
  return {
    version: 'purchase-reconciliation-v1',
    currency: first.currency,
    exponent: first.exponent,
    amountBasis: basis === 'cash' ? null : basis,
    purchasedMinor: purchased.toString(),
    creditedMinor: credited.toString(),
    netPurchasedMinor: (purchased + credited).toString(),
    paidMinor: paid.toString(),
    remainingPayableMinor: (purchased + credited - paid).toString(),
    committedMinor: committed.toString(),
    remainingCommitmentMinor: [...obligations.values()]
      .reduce((sum, amount) => sum + amount, 0n)
      .toString(),
    unallocatedCashMinor: (totalOf('cash_settlement') + totalOf('cash_refund') - paid).toString(),
    factIds: facts.map((fact) => fact.id),
    allocationIds: allocations.map((entry) => entry.id),
  };
}
