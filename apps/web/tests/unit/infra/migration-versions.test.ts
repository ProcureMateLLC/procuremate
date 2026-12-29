import { describe, it, expect } from 'vitest';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The migration ledger has shipped a DUPLICATE version prefix twice (PR #438,
 * #440) — two files sharing a version silently collide when applied. This guard
 * fails CI on any duplicate. It deliberately checks ONLY for duplicates, not
 * monotonic/contiguous numbering: the ledger intentionally skips 0055/0056 and
 * switches from the 0001.. numeric scheme to a 20260626.. timestamp scheme, so
 * a contiguity check would false-fail.
 */
function migrationVersions(): string[] {
  const dir = resolve(process.cwd(), '../../supabase/migrations');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => f.split('_')[0] ?? f);
}

describe('supabase migration versioning', () => {
  it('has no duplicate version prefixes', () => {
    const versions = migrationVersions();
    const seen = new Map<string, number>();
    for (const v of versions) seen.set(v, (seen.get(v) ?? 0) + 1);
    const duplicates = [...seen.entries()].filter(([, n]) => n > 1).map(([v]) => v);
    expect(duplicates, `duplicate migration version prefixes: ${duplicates.join(', ')}`).toEqual(
      [],
    );
  });

  it('finds a non-trivial number of migrations (sanity: path resolved)', () => {
    expect(migrationVersions().length).toBeGreaterThan(100);
  });
});
