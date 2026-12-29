import { describeReorderBy, type ReorderByView } from '@/lib/buy-agent/reorder-by';
import { formatSpendMoney } from '@/lib/reports/spend-metrics';
import type { ItemIntelligenceV1 } from './item-intelligence';

/** Existing evidence-row shape, also understood by installed handhelds. No new decision math. */
export function describeItemIntelligence(
  answer: ItemIntelligenceV1,
  unitOf: (n: number) => string = (n) => (n === 1 ? 'unit' : 'units'),
): ReorderByView {
  const { reorder, purchase, stock, scope } = answer;
  const view: ReorderByView = reorder.plan
    ? describeReorderBy(reorder.plan, unitOf)
    : {
        when: null,
        headline: 'Move stock first',
        summary: null,
        detail:
          'The existing stock plan can cover this shortage with an internal move. Review the move in Restock.',
        rows: [],
        footnote: null,
        nextAction: null,
        orderToday: false,
      };
  // A failed count-health read must also suppress any otherwise dated plan and quantity.
  if (reorder.nextAction === 'verify_count') {
    view.when = null;
    view.headline = 'Verify the count before planning';
    view.summary = null;
    view.detail = stock.authority?.items.some((row) => row.anchor_at)
      ? 'Review source status and reconcile the complete count in Purchasing settings before relying on an order date or quantity.'
      : 'The count is missing, conflicting or could not be checked. Verify the count on this item before relying on an order date or quantity.';
    view.footnote = null;
    view.nextAction = null;
    view.orderToday = false;
    view.rows = view.rows.filter((row) => row.label !== 'Suggested quantity');
  } else if (reorder.nextAction === 'set_target') {
    view.when = null;
    view.headline = 'Set a target before planning';
    view.summary = null;
    view.detail =
      'Set a target for this item to measure the shortage. A usage estimate alone does not establish how much to buy.';
    view.nextAction = { kind: 'set_target', label: 'Set a target' };
    view.orderToday = false;
  } else if (!reorder.plan && reorder.action !== 'move') {
    Object.assign(view, itemIntelligenceUnavailableView());
  }
  view.rows = view.rows.filter((row) => row.label !== 'On hand');
  view.rows.unshift(
    { label: 'Scope', value: 'This exact product · this building, all rooms' },
    {
      label: 'On hand in this building',
      value:
        stock.onHand === null
          ? 'Not verified — check the count'
          : `${stock.onHand} ${unitOf(stock.onHand)}`,
    },
  );
  view.rows.push(
    {
      label: 'Purchase period',
      value: `${scope.window.start} to ${scope.window.end} (end excluded; ${scope.window.timezone})`,
    },
    {
      label: 'Verified purchase spend',
      value:
        purchase.status === 'available'
          ? purchase.spend?.length
            ? purchase.spend.map(formatSpendMoney).join(' · ')
            : 'No verified purchase facts in this scope'
          : purchase.status === 'restricted'
            ? 'Included with Pro'
            : purchase.status === 'unavailable'
              ? 'Could not load purchase evidence — retry'
              : 'Purchase evidence not requested',
    },
    {
      label: 'Purchase basis',
      value:
        'Gross purchases less linked supplier credits, on purchase business date. Payments, orders and physical receipts are separate.',
    },
  );
  if (purchase.quantity) {
    const quantities = purchase.quantity.byUnit.map((row) => `${row.quantity} ${row.unit}`);
    if (purchase.quantity.unknownCount)
      quantities.push(`${purchase.quantity.unknownCount} with unknown quantity or unit`);
    view.rows.push({
      label: 'Recorded purchase quantity',
      value: quantities.join(' · ') || 'No verified purchase quantities in this scope',
    });
  }
  if (purchase.lastPrice) {
    const price = purchase.lastPrice;
    view.rows.push({
      label: 'Last recorded purchase price',
      value: `${formatSpendMoney(price)} per ${price.perQuantity} ${price.unit} · ${price.businessDate} · allocated gross amount, not payment proof`,
    });
  }
  if (purchase.coverage) {
    const coverage = purchase.coverage;
    view.rows.push({
      label: 'Purchase coverage',
      value: `Recorded facts only; source coverage unknown. ${coverage.excludedFactCount} excluded; ${coverage.unlocatedFactCount} unlocated. Workspace review: ${coverage.pendingReviewCount} pending; ${coverage.unverifiedUnknownDateCount} unreviewed with unknown dates.`,
    });
  }
  view.rows.push(
    {
      label: 'Last verified count',
      value: stock.lastVerified?.at ?? 'No complete count receipt recorded for this scope',
    },
    {
      label: 'Stock sources',
      value:
        stock.authorityStatus === 'available'
          ? 'Verified stock mapping and protected source writes. Available-to-promise stock is not established.'
          : stock.authorityStatus === 'not_managed'
            ? 'No connected stock authority for this scope. Recorded stock is not confirmed available stock.'
            : stock.authorityStatus === 'partial'
              ? 'Source checks need review in Purchasing settings. Recorded stock is not confirmed available stock.'
              : 'Source checks could not be loaded. Reload to retry; stock is not verified.',
    },
    {
      label: 'Last source processing',
      value: answer.provenance.sourceSync
        ? `${answer.provenance.sourceSync} · does not establish complete history coverage`
        : 'No current source processing time verified for the complete scope',
    },
    { label: 'Evidence read at', value: scope.asOf },
  );
  return view;
}

export function itemIntelligenceUnavailableView(): ReorderByView {
  return {
    when: null,
    headline: 'Item evidence unavailable',
    summary: null,
    detail:
      'Could not load this item’s stock, purchase and timing evidence. Reload to retry; no order date or spend total is available.',
    rows: [],
    footnote: null,
    nextAction: null,
    orderToday: false,
  };
}
