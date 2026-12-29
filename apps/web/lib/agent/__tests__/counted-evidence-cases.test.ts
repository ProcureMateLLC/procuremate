import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildSemanticResult, semanticResultIngestSchema } from '../semantic-result';

/**
 * fixtures/camera/counted-evidence-cases.json names three verdicts per counted
 * semantic-v1 result: the Helper's, this route's and the database's. This file answers
 * the `http` column. agent/tests/test_counted_evidence_cases.py answers `helper` and the
 * Python replica's `database`; CI's pgTAP job answers `database` from the generated
 * supabase/tests/camera_counted_evidence_cases.test.sql. A case whose verdicts differ
 * says why in the file, so changing this schema's rule fails here until the case is
 * edited on purpose.
 */
interface CountedCase {
  id: string;
  what: string;
  body: {
    observation: unknown;
    quantity_evidence: unknown;
    catalog_selection: unknown;
    observed_label: unknown;
  };
  expect: { helper: boolean; http: boolean; database: boolean };
  review_only?: string;
  known_divergence?: string;
}

const CASES = (
  JSON.parse(
    readFileSync(
      new URL('../../../../../fixtures/camera/counted-evidence-cases.json', import.meta.url),
      'utf8',
    ),
  ) as { schema: string; cases: CountedCase[] }
).cases;

describe('counted evidence cases: the results route', () => {
  it('reads the fifteen cases of counted-evidence-cases-v1', () => {
    expect(CASES).toHaveLength(15);
    expect(new Set(CASES.map((c) => c.id)).size).toBe(15);
  });

  it.each(CASES.map((c) => [c.id, c] as const))('answers %s as the http column says', (_, c) => {
    const parsed = semanticResultIngestSchema.safeParse(c.body);
    expect(parsed.success, `${c.id}: ${c.what}`).toBe(c.expect.http);
  });

  const accepted = CASES.filter((c) => c.expect.http);
  it.each(accepted.map((c) => [c.id, c] as const))(
    'stores %s exactly as the case file and the pgTAP summary assume',
    (_, c) => {
      const parsed = semanticResultIngestSchema.parse(c.body);
      // The fixtures are already in stored form: trimming changes nothing.
      expect(parsed).toEqual(c.body);
      const { summary } = buildSemanticResult(parsed);
      expect(summary.semantic).toEqual(c.body.observation);
      expect(summary.quantity_evidence).toEqual(c.body.quantity_evidence);
      expect(summary.catalog_selection).toEqual(c.body.catalog_selection);
      expect(summary.observed_label).toEqual(c.body.observed_label);
    },
  );
});
