import { describe, expect, it } from 'vitest';
import { evaluateSeasonalPriceCandidate } from '../seasonal-price-candidate';
import { assessPriceOpportunity, inspectComparablePriceHistory } from '../price-opportunity';
import { seasonalFixture, seasonalPoint, seasonalSnapshot } from './seasonal-price-fixture';

describe('provisional seasonal candidate: local evaluation only', () => {
  it('evaluates 24 training and 12 later months with exact errors and separate operational costs', () => {
    const input = seasonalFixture();
    const result = evaluateSeasonalPriceCandidate(input);
    expect(result.policy.version).toBe('restock-seasonal-candidate-v1');
    expect(result.policy.status).toBe('provisional_evaluation');
    expect(result.customerAdvice).toBe('disabled');
    expect(result.automaticOrderingEligible).toBe(false);
    expect(result.split).toMatchObject({
      trainingFrom: '2023-01',
      holdoutFrom: '2025-01',
      through: '2025-12',
    });
    expect(result.priceError).toMatchObject({
      pairedMonths: 12,
      candidate: { numeratorMinor: '0', denominator: '24' },
      lastObserved: { numeratorMinor: '24000', denominator: '24' },
    });
    expect(result.costs).toMatchObject({
      state: 'evaluated',
      waits: 6,
      buyNowMinor: '18000',
      candidateMinor: '12000',
      savingsMinor: '6000',
    });
    expect(result.meetsProvisionalThresholds).toBe(true);
    expect(result.months.filter((m) => m.localAction === 'wait_candidate')).toHaveLength(6);
    expect(result.current?.localAction).toBe('buy_now');
    expect(result.history.points).toHaveLength(37);
    expect(result.realPredictiveUsefulness).toBe('not_established');
  });
  it('retains insufficient or incompatible history without fabricating annual evidence', () => {
    const input = seasonalFixture();
    const result = evaluateSeasonalPriceCandidate({
      ...input,
      observations: input.observations.slice(-3),
    });
    expect(result.state).toBe('insufficient_evidence');
    expect(result.meetsProvisionalThresholds).toBe(false);
    expect(result.history.points).toHaveLength(3);
    expect(result.current?.localAction).toBe('unavailable');
    const other = input.observations.map((p) => ({ ...p, series: { ...p.series, kind: 'paid' } }));
    expect(
      evaluateSeasonalPriceCandidate({ ...input, observations: other }).history.points,
    ).toEqual([]);
  });
  it('does not let future or late-known evidence and revisions change earlier predictions', () => {
    const input = seasonalFixture();
    const before = evaluateSeasonalPriceCandidate(input);
    const revised = {
      ...input.observations[0]!,
      availableAt: '2025-12-15T00:00:00Z',
      deliveredTotal: { ...input.observations[0]!.deliveredTotal, amountMinor: '900000' },
    };
    const changed = evaluateSeasonalPriceCandidate({
      ...input,
      observations: [
        ...input.observations,
        revised,
        {
          ...seasonalPoint(40),
          deliveredTotal: { currency: 'USD', exponent: 2, amountMinor: '1' },
        },
      ],
    });
    expect(changed.months.slice(0, 11).map((m) => m.prediction)).toEqual(
      before.months.slice(0, 11).map((m) => m.prediction),
    );
    expect(changed.months[11]?.prediction).toEqual(before.months[11]?.prediction);
    const late = evaluateSeasonalPriceCandidate({
      ...input,
      observations: input.observations.map((p) => ({ ...p, availableAt: input.asOf })),
    });
    expect(late.priceError.pairedMonths).toBe(0);
    expect(late.state).toBe('insufficient_evidence');
  });
  it('reports absent availability timestamps and missing P11/quote snapshots as evidence gaps', () => {
    const input = seasonalFixture();
    const missing = input.observations.map(({ availableAt: _availableAt, ...p }) => p);
    const result = evaluateSeasonalPriceCandidate({ ...input, observations: missing });
    expect(result.excludedAvailability).toBe(37);
    expect(result.state).toBe('insufficient_evidence');
    const priceOnly = evaluateSeasonalPriceCandidate({ ...input, decisions: [] });
    expect(priceOnly.priceError.pairedMonths).toBe(12);
    expect(priceOnly.costs.state).toBe('insufficient_evidence');
    expect(priceOnly.meetsProvisionalThresholds).toBe(false);
  });
  it('does not authorize waiting on uncertainty, an earlier deadline, late delivery or stale prices', () => {
    for (const kind of ['stock', 'deadline', 'delivery', 'stale', 'conflict'] as const) {
      const input = seasonalFixture();
      const frame = input.decisions[0]!;
      if (frame.before.request.plan?.status !== 'dated') throw new Error('dated');
      if (kind === 'stock') frame.before.request.plan.evidence.stockNeedsVerification = true;
      if (kind === 'deadline') frame.before.request.plan.daysUntilOrder = 0;
      if (kind === 'conflict')
        frame.before.request.plan.evidence.projection!.excluded.conflicting = 1;
      if (kind === 'stale') frame.before.request.maxAgeSeconds = 1;
      if (kind === 'delivery') frame.after.request.plan = null;
      const result = evaluateSeasonalPriceCandidate(input);
      expect(result.months[0]?.localAction).not.toBe('wait_candidate');
      expect(result.customerAdvice).toBe('disabled');
    }
  });
  it('keeps all holdout outcomes, including losses, instead of selecting only successful waits', () => {
    const input = seasonalFixture();
    const loss = seasonalPoint(24, '10000');
    input.observations[24] = loss;
    input.decisions[0]!.after = seasonalSnapshot(loss, loss.observedAt);
    const later = {
      ...seasonalPoint(24),
      id: 'later-january',
      evidenceId: 'later-january-evidence',
      observedAt: '2025-01-15T00:00:00Z',
      availableAt: '2025-01-15T00:00:00Z',
    };
    input.observations.push(later);
    input.decisions[1]!.before = seasonalSnapshot(later, input.decisions[1]!.before.request.asOf);
    const result = evaluateSeasonalPriceCandidate(input);
    expect(BigInt(result.costs.savingsMinor!)).toBeLessThan(0n);
    expect(result.meetsProvisionalThresholds).toBe(false);
  });
  it('preserves half-minor medians and large exact amounts', () => {
    const input = seasonalFixture();
    input.observations[0]!.deliveredTotal.amountMinor = '9007199254740993';
    input.observations[12]!.deliveredTotal.amountMinor = '9007199254740994';
    const result = evaluateSeasonalPriceCandidate(input);
    expect(result.months[0]?.prediction).toMatchObject({
      numeratorMinor: '18014398509481987',
      denominator: '2',
    });
  });
  it('rejects duplicate decision months, mismatched scopes and future snapshots', () => {
    const input = seasonalFixture();
    const duplicate = evaluateSeasonalPriceCandidate({
      ...input,
      decisions: [...input.decisions, input.decisions[0]!],
    });
    expect(duplicate.months[0]?.reasons).toContain('duplicate_decision_month');
    input.decisions[0]!.before.request.organizationId = 'other';
    const result = evaluateSeasonalPriceCandidate(input);
    expect(result.months[0]?.localAction).toBe('unavailable');
    expect(result.months[0]?.buyNowMinor).toBeNull();
  });
  it('does not turn synthetic success into customer-facing wait advice', () => {
    const input = seasonalFixture();
    const result = evaluateSeasonalPriceCandidate(input);
    expect(result.meetsProvisionalThresholds).toBe(true);
    const history = inspectComparablePriceHistory(input.series, input.observations, input.asOf);
    const publicResult = assessPriceOpportunity(
      input.current.request,
      input.current.offers,
      history,
    );
    expect(publicResult.action).not.toBe('wait');
    expect(publicResult.forecast).toBeNull();
    expect(publicResult.holdout).toBeNull();
  });
  it('produces only a local next-calendar-month candidate and never relaxes the P11 deadline', () => {
    const input = seasonalFixture();
    input.observations[36]!.deliveredTotal.amountMinor = '3000';
    input.current = seasonalSnapshot(input.observations[36]!, input.asOf);
    const result = evaluateSeasonalPriceCandidate(input);
    expect(result.current).toMatchObject({
      localAction: 'wait_candidate',
      waitUntil: '2026-02-01T00:00:00.000Z',
      prediction: { numeratorMinor: '4000', denominator: '2' },
    });
    expect(result.customerAdvice).toBe('disabled');
    if (input.current.request.plan?.status !== 'dated') throw new Error('dated');
    input.current.request.plan.daysUntilOrder = 0;
    expect(evaluateSeasonalPriceCandidate(input).current).toMatchObject({
      localAction: 'buy_now',
      waitUntil: null,
    });
    input.current.request.plan.evidence.stockNeedsVerification = true;
    expect(evaluateSeasonalPriceCandidate(input).current?.localAction).toBe('unavailable');
  });
  it('reports coverage holes, zero or unknown prices and paid history honestly', () => {
    const input = seasonalFixture();
    const gaps = evaluateSeasonalPriceCandidate({
      ...input,
      observations: input.observations.filter((_, i) => i % 4 !== 0),
    });
    expect(gaps.coverage.missingMonths.length).toBeGreaterThan(0);
    expect(gaps.state).toBe('insufficient_evidence');
    const paid = evaluateSeasonalPriceCandidate({
      ...input,
      series: { ...input.series, kind: 'paid' },
      observations: input.observations.map((p) => ({
        ...p,
        series: { ...p.series, kind: 'paid' },
      })),
    });
    expect(paid.priceError.pairedMonths).toBe(12);
    expect(paid.costs.state).toBe('insufficient_evidence');
    expect(paid.current?.localAction).toBe('unavailable');
    const zero = evaluateSeasonalPriceCandidate({
      ...input,
      observations: input.observations.map((p) => ({
        ...p,
        deliveredTotal: { ...p.deliveredTotal, amountMinor: '0' },
      })),
    });
    expect(zero.meetsProvisionalThresholds).toBe(false);
    const unknown = evaluateSeasonalPriceCandidate({
      ...input,
      observations: input.observations.map((p) => ({ ...p, deliveredTotal: null })),
    });
    expect(unknown.history.points).toEqual([]);
    expect(unknown.state).toBe('insufficient_evidence');
  });
  it('never counts a purchase or suggests buying when P11 has no purchase need', () => {
    for (const missing of ['suggestion', 'target', 'finite_quantity'] as const) {
      const input = seasonalFixture();
      const before = input.decisions[0]!.before.request.plan!;
      const current = input.current.request.plan!;
      if (missing === 'suggestion') before.suggested = current.suggested = null;
      if (missing === 'target') before.nextAction = current.nextAction = 'set_target';
      if (missing === 'finite_quantity') {
        before.suggested!.units = NaN;
        current.suggested!.units = NaN;
      }
      const result = evaluateSeasonalPriceCandidate(input);
      expect(result.months[0]).toMatchObject({
        localAction: 'unavailable',
        buyNowMinor: null,
        candidateCostMinor: null,
      });
      expect(result.months[0]?.reasons).toContain('purchase_need_unverified');
      expect(result.current?.localAction).toBe('unavailable');
      expect(result.costs.state).toBe('insufficient_evidence');
    }
  });
  it('never passes the cost gate by dropping an unpaired holdout month', () => {
    const input = seasonalFixture();
    input.observations = input.observations.filter((p) => p.id !== 'month-25');
    const result = evaluateSeasonalPriceCandidate(input);
    expect(result.coverage.passesProvisionalThreshold).toBe(true);
    expect(result.priceError.pairedMonths).toBe(11);
    expect(result.costs).toMatchObject({
      state: 'insufficient_evidence',
      decisionMonths: 12,
      buyNowMinor: null,
      candidateMinor: null,
      savingsMinor: null,
    });
    expect(result.costs.unpricedMonths).toContain('2025-02');
    expect(result.meetsProvisionalThresholds).toBe(false);
  });
  it('does not borrow availability from rejected evidence or a hindsight stock snapshot', () => {
    const input = seasonalFixture();
    input.observations[0]!.availableAt = '2023-01-15T00:00:00Z';
    const rejected = {
      ...input.observations[0]!,
      availableAt: '2023-01-01T00:00:00Z',
      series: { ...input.series, organizationId: 'other' },
    };
    const result = evaluateSeasonalPriceCandidate({
      ...input,
      observations: [...input.observations, rejected],
    });
    expect(result.availability.find((p) => p.id === 'month-0')?.availableAt).toBe(
      '2023-01-15T00:00:00Z',
    );
    input.decisions[0]!.before.availableAt = '2025-01-15T00:00:00Z';
    const hindsight = evaluateSeasonalPriceCandidate(input);
    expect(hindsight.months[0]?.localAction).toBe('unavailable');
    expect(hindsight.costs.state).toBe('insufficient_evidence');
    expect(hindsight.meetsProvisionalThresholds).toBe(false);
  });
});
