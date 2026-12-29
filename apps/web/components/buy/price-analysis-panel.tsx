'use client';

import { useState } from 'react';
import type { PriceAnalysisResponse } from '@/lib/pricing/price-analysis-load';
import { formatSpendMoney } from '@/lib/reports/spend-metrics';
import { Input } from '@/components/ui/input';

const date = (value: string) => new Date(value).toLocaleString();
const reason = (value: string) => value.replaceAll('_', ' ');
function safeLink(value: string) {
  try {
    return ['https:', 'http:'].includes(new URL(value).protocol) ? value : undefined;
  } catch {
    return undefined;
  }
}
export function PriceAnalysisPanel({
  value,
  busy,
  onQuantity,
  onRefresh,
}: {
  value: PriceAnalysisResponse;
  busy: boolean;
  onQuantity: (units: string) => void;
  onRefresh: () => void;
}) {
  const analysis = value.analysis;
  const [quantity, setQuantity] = useState(analysis?.requiredUnits ?? '');
  if (!analysis)
    return (
      <section aria-label="Delivered price and history">
        <p>
          Confirm the exact product and location in Inventory to compare delivered costs and
          history.
        </p>
      </section>
    );
  return (
    <section aria-label="Delivered price and history" className="pm-home-card">
      <h3>Delivered price for your quantity</h3>
      <p className="pm-muted">
        Stored evidence only. Opening this comparison does not check a provider or spend credit.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (/^[1-9]\d{0,6}$/.test(quantity)) onQuantity(quantity);
        }}
      >
        <label>
          Required units{' '}
          <Input
            inputMode="numeric"
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
            pattern="[1-9][0-9]{0,6}"
            required
          />
        </label>
        <button type="submit" className="pm-btn" disabled={busy}>
          Compare quantity
        </button>
      </form>
      <p>
        Required quantity: {analysis.requiredUnits ?? 'unknown — enter the units you need'}. Safe
        reorder deadline:{' '}
        {analysis.orderBy ? date(analysis.orderBy) : 'unverified — verify counts and usage'}.
      </p>
      {analysis.comparisons.length === 0 ? (
        <p>
          No retained verified offers for this exact product and destination. Stored estimates below
          do not establish a delivered winner.
        </p>
      ) : (
        analysis.comparisons.map((group) => (
          <div
            key={JSON.stringify([
              group.request.variant,
              group.request.currency,
              group.request.condition,
              group.request.baseUnit,
            ])}
          >
            <h4>
              {group.request.variant} · {group.request.condition} · {group.request.currency}
            </h4>
            {group.result?.bestOfferId ? (
              <p className="pm-pill is-pos">
                Lowest comparable delivered total is identified below.
              </p>
            ) : (
              <p className="pm-pill is-warn">No verified delivered winner</p>
            )}
            {group.offers.map((offer) => {
              const row = group.result?.rows.find((r) => r.offerId === offer.offerId);
              return (
                <article key={offer.offerId} className="pm-home-card">
                  <h4>{offer.sellerId}</h4>
                  <p>
                    {row?.packs ?? 'Unknown'} packs · {row?.suppliedUnits ?? 'unknown'}{' '}
                    {group.request.baseUnit} supplied · {row?.excessUnits ?? 'unknown'} excess
                    units.
                  </p>
                  <dl>
                    {Object.entries(offer.costs).map(([name, cost]) => (
                      <div key={name}>
                        <dt>{name}</dt>
                        <dd>
                          {cost.amountMinor !== null
                            ? formatSpendMoney({
                                amountMinor: cost.amountMinor,
                                currency: offer.currency,
                                exponent: offer.exponent,
                              })
                            : 'Unknown'}{' '}
                          · {reason(cost.state)} · {reason(cost.basis)}
                        </dd>
                      </div>
                    ))}
                  </dl>
                  <p>
                    Delivered total: {row?.total ? formatSpendMoney(row.total) : 'Unknown'}
                    {row?.eligible && group.result?.bestOfferId === offer.offerId
                      ? ' · lowest comparable total'
                      : ''}
                    .
                  </p>
                  <p>
                    Observed {date(offer.source.observedAt)} · expires{' '}
                    {offer.expiresAt ? date(offer.expiresAt) : 'unknown'}.
                  </p>
                  <p>
                    Arrival:{' '}
                    {offer.arrival
                      ? `${date(offer.arrival.earliest)} – ${date(offer.arrival.latest)}`
                      : 'unknown'}
                    . Delivery feasibility:{' '}
                    {row?.eligible ? 'within the verified shortage boundary' : 'not established'}.
                  </p>
                  {!!row?.reasons.length && (
                    <p>Needs verification: {row.reasons.map(reason).join('; ')}.</p>
                  )}
                  {safeLink(offer.source.url) && (
                    <a href={safeLink(offer.source.url)} target="_blank" rel="noopener noreferrer">
                      Source quote
                    </a>
                  )}
                </article>
              );
            })}
          </div>
        ))
      )}
      {value.canRefresh ? (
        <button type="button" className="pm-btn" disabled={busy} onClick={onRefresh}>
          Check current prices · uses AI credit
        </button>
      ) : (
        <p className="pm-muted">
          Current provider checks are not configured or permitted for this account.
        </p>
      )}
      {value.refresh && 'listings' in value.refresh && (
        <ul aria-label="Price check results">
          {value.refresh.listings.map((listing, index) => (
            <li key={`${listing.productUrl}:${index}`}>
              {listing.retailer ?? 'Store'}: {reason(listing.outcome.state)}
              {'reason' in listing.outcome ? ` — ${reason(listing.outcome.reason)}` : ''}
              {'detail' in listing.outcome ? ` — ${listing.outcome.detail}` : ''}
            </li>
          ))}
        </ul>
      )}
      <details>
        <summary>
          Observed quote history (
          {analysis.legacyQuotes.length +
            analysis.series.reduce((n, s) => n + s.observations.length, 0)}
          )
        </summary>
        <p>
          Quotes are not paid prices. Different products, packs, sellers, locations, currencies and
          terms stay separate. Missing costs and missing months are not filled in.
        </p>
        {analysis.legacyQuotes.map((quote) => (
          <p key={quote.id}>
            {date(quote.quotedAt)} · {quote.supplier} · {quote.currency} {quote.unitPrice} per
            recorded unit · recorded pack {quote.packSize}. Legacy estimate: tax, fees, exact terms
            and delivery are unverified.
          </p>
        ))}
        {analysis.series.map((series) => (
          <div key={series.key}>
            <h4>
              {series.identity.variant} · {series.identity.sellerId} · {series.identity.packUnits}{' '}
              {series.identity.baseUnit}/pack · {series.identity.currency} ·{' '}
              {series.identity.requiredUnits} required units
            </h4>
            <table>
              <caption>Original observations only</caption>
              <thead>
                <tr>
                  <th>Observed</th>
                  <th>Available to Procuremate</th>
                  <th>Comparable delivered amount</th>
                </tr>
              </thead>
              <tbody>
                {series.observations.map((point) => (
                  <tr key={point.id}>
                    <td>{date(point.observedAt)}</td>
                    <td>{date(point.availableAt)}</td>
                    <td>
                      {point.deliveredTotal
                        ? formatSpendMoney(point.deliveredTotal)
                        : 'Insufficient evidence'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
        {!analysis.legacyQuotes.length && !analysis.series.length && (
          <p>No captured quote observations.</p>
        )}
      </details>
      <details>
        <summary>Purchases and payment-supported prices</summary>
        <p>
          Captured records for the last three years in this building. An invoice does not prove
          payment or receipt of stock.
        </p>
        {analysis.financialAccess === 'restricted' ? (
          <p>Purchase history is included with Pro.</p>
        ) : analysis.purchaseHistory.length === 0 ? (
          <p>No permitted captured purchase records in this scope.</p>
        ) : (
          analysis.purchaseHistory.map((purchase) => (
            <article key={purchase.id}>
              <p>
                {purchase.date} · {purchase.supplier ?? 'Unknown supplier'} ·{' '}
                {reason(purchase.kind)}: {formatSpendMoney(purchase)} for{' '}
                {purchase.quantity ?? 'unknown quantity'} {purchase.unit ?? 'unknown unit'}.
              </p>
              <p>
                Payment: {reason(purchase.payment)}
                {purchase.supportedPaymentMinor !== null
                  ? ` · ${formatSpendMoney({ ...purchase, amountMinor: purchase.supportedPaymentMinor })} supported by allocations`
                  : ''}
                .
              </p>
              <p>{purchase.comparisonReason} This record is not a comparable seasonal price.</p>
            </article>
          ))
        )}
      </details>
      <details>
        <summary>Seasonal evidence · {reason(analysis.seasonalState)}</summary>
        <p>
          Customer waiting advice is disabled. Seasonal predictions cannot authorize an automatic
          order or move the safe reorder deadline.
        </p>
        <p>
          Provisional evaluation policy restock-seasonal-candidate-v1: 24 training months, 12
          chronological holdout months; at least 10 observed months in each rolling year, two
          training observations per calendar month, three verified holdout waits and a 5% candidate
          reduction. These are evaluation settings, not proven guarantees.
        </p>
        {!analysis.series.length && (
          <p>
            Insufficient evidence: no comparable stored series. No historical prices or stock
            snapshots were invented.
          </p>
        )}
        {analysis.series.map((series) => (
          <div key={series.key}>
            <p>
              Current timing: {reason(series.opportunity.action)}.{' '}
              {series.opportunity.reasons.map(reason).join('; ')}.
            </p>
            <p>
              {series.identity.variant} · {series.identity.sellerId}:{' '}
              {reason(series.evaluation.state)}.
            </p>
            <p>
              Training {series.evaluation.split.trainingFrom}–
              {series.evaluation.split.trainingThrough}; holdout{' '}
              {series.evaluation.split.holdoutFrom}–{series.evaluation.split.through}.{' '}
              {series.evaluation.history.points.length} comparable observations;{' '}
              {series.evaluation.coverage.missingMonths.length} missing months.{' '}
              {series.evaluation.priceError.pairedMonths}/12 price-error comparisons against last
              observed price; {series.evaluation.costs.evaluatedMonths}/12 complete decision
              outcomes against buy now.
            </p>
            <p>
              Predictive usefulness: not established. Original stock/delivery snapshots are required
              for operational holdout outcomes.
            </p>
          </div>
        ))}
      </details>
    </section>
  );
}
