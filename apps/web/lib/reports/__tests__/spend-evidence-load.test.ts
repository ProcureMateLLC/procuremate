import { describe, expect, it, vi } from 'vitest';
import { spendFactFixture, spendMetricFixture, SPEND_ORG } from '@/tests/fixtures/spend-metrics';
import { loadSpendEvidence } from '../spend-evidence-load';
const fact = spendFactFixture(),
  scope = spendMetricFixture().request,
  evidenceId = '30000000-0000-4000-8000-000000000001';
function client(
  claim: unknown = { id: fact.claimId, provider: 'manual', revision: '1', receipt: { evidenceId } },
  evidence: unknown = { id: evidenceId, invoice_id: null },
) {
  const queries: { table: string; filters: unknown[][] }[] = [];
  const from = (table: string) => {
    const query = { table, filters: [] as unknown[][] };
    queries.push(query);
    const chain = {
      select: () => chain,
      eq: (...args: unknown[]) => {
        query.filters.push(args);
        return chain;
      },
      maybeSingle: () =>
        Promise.resolve({
          data: table === 'purchase_source_claims' ? claim : evidence,
          error: null,
        }),
    };
    return chain;
  };
  const rpc = vi.fn().mockResolvedValue({ data: spendMetricFixture(scope, [fact]), error: null });
  return { sb: { from, rpc } as never, queries, rpc };
}
describe('spend evidence provenance', () => {
  it('rechecks current metric eligibility and reads only the posting evidence under the session org', async () => {
    const c = client();
    await loadSpendEvidence(c.sb, SPEND_ORG, { factId: fact.id, scope });
    expect(c.rpc).toHaveBeenCalledWith('load_spend_metrics_v1', {
      p_org: SPEND_ORG,
      p_request: scope,
    });
    expect(c.queries).toHaveLength(2);
    for (const query of c.queries)
      expect(query.filters).toContainEqual(['organization_id', SPEND_ORG]);
    expect(c.queries[1]?.filters).toEqual(
      expect.arrayContaining([
        ['id', evidenceId],
        ['claim_id', fact.claimId],
        ['own_analytics', true],
      ]),
    );
  });
  it('rejects a fact outside the revalidated page without private table reads', async () => {
    const c = client();
    await expect(
      loadSpendEvidence(c.sb, SPEND_ORG, { factId: '10000000-0000-4000-8000-000000000099', scope }),
    ).rejects.toMatchObject({ code: '40001' });
    expect(c.queries).toHaveLength(0);
  });
  it.each([null, { id: fact.claimId, receipt: {} }])(
    'does not substitute a linked supplemental source for missing posting evidence',
    async (claim) => {
      await expect(
        loadSpendEvidence(client(claim).sb, SPEND_ORG, { factId: fact.id, scope }),
      ).rejects.toMatchObject({ code: '42501' });
    },
  );
  it('rejects revoked or RLS-hidden evidence after the aggregate read', async () => {
    await expect(
      loadSpendEvidence(client(undefined, null).sb, SPEND_ORG, { factId: fact.id, scope }),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
