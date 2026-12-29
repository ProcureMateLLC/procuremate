import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PRODUCTION_CLIP_POLICY, clipPolicyId, clipReadingRequest } from '../clip-recognition';
import {
  CLIP_POLICY_VARIANTS,
  EFFORT_ARM_MAX_TOKENS,
  MIRROR_RULE,
  REACH_WINDOW_HINT,
} from '../clip-recognition-variants';
import { roomProductCatalogSchema } from '../room-product-catalog';
import { catalogClipPolicyId, catalogClipReadingRequest } from '../room-product-recognition';

/**
 * The eval-only prompt and generation variants (camera model workflow plan, PR-7 /
 * M20, decision D22). Their fixtures are checked by `clip-recognition-contract.test.ts`;
 * this file holds what each one changes and that production can never send one.
 */

const MODEL = 'gemini-3.8-flash';
const SAMPLING = { every_s: 0.25, max_edge: 768, jpeg_quality: 80 };
const FRAMES = [
  { t: 0, jpeg_b64: 'AAAA' },
  { t: 1.25, jpeg_b64: 'BBBB' },
];
const REACH = { entry_s: 0.25, exit_s: 1.25 };
const CATALOG = roomProductCatalogSchema.parse({
  contract: 'room-catalog-v1',
  snapshot_id: `sha256:${'a'.repeat(64)}`,
  room_id: '22222222-2222-4222-a222-222222222222',
  truncated: false,
  items: [],
});
const WEB = resolve(__dirname, '..', '..', '..');
// An import, re-export, dynamic import or require of the variants module, by any path.
const IMPORTS_VARIANTS =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"][^'"]*clip-recognition-variants(?:\.[cm]?[jt]s)?['"]/;
const NOT_SOURCE = new Set(['node_modules', '.next', 'coverage', '__tests__', 'tests', 'public']);

function variant(name: string) {
  const found = CLIP_POLICY_VARIANTS.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no committed variant ${name}`);
  return found;
}

/** Every production source file under `dir`: tests and build output left out. */
function sources(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (NOT_SOURCE.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sources(path));
    else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.test\.[jt]sx?$/.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

describe('the eval-only clip policy variants (plan PR-7, D22)', () => {
  it('are the committed variants, in the plan’s order', () => {
    expect(CLIP_POLICY_VARIANTS.map(({ name }) => name)).toEqual([
      'mirror-rule',
      'reach-window-hint',
      'reasoning-effort-medium',
      'reasoning-effort-high',
    ]);
    for (const { change } of CLIP_POLICY_VARIANTS) expect(change.length).toBeGreaterThan(20);
  });

  it('each change one thing and keep the rest of production', () => {
    const production = PRODUCTION_CLIP_POLICY;
    const mirror = variant('mirror-rule').policy;
    expect({ ...mirror, prompt: production.prompt }).toEqual(production);
    expect(mirror.prompt.replace(`${MIRROR_RULE}\n`, '')).toBe(production.prompt);
    expect(MIRROR_RULE).toMatch(/reflection/);

    const hinted = variant('reach-window-hint').policy;
    expect({ ...hinted, prompt: production.prompt }).toEqual(production);
    expect(hinted.prompt.replace(`${REACH_WINDOW_HINT}\n`, '')).toBe(production.prompt);
    expect(REACH_WINDOW_HINT.split('{reach_entry}')).toHaveLength(2);
    expect(REACH_WINDOW_HINT.split('{reach_exit}')).toHaveLength(2);

    // Each effort arm differs only in its effort and the ceiling both arms share.
    for (const effort of ['medium', 'high'] as const) {
      expect(variant(`reasoning-effort-${effort}`).policy).toEqual({
        ...production,
        generation: {
          ...production.generation,
          reasoning_effort: effort,
          max_tokens: EFFORT_ARM_MAX_TOKENS,
        },
      });
    }
  });

  it('give both effort arms room to think past production’s ceiling', () => {
    expect(EFFORT_ARM_MAX_TOKENS).toBeGreaterThanOrEqual(
      PRODUCTION_CLIP_POLICY.generation.max_tokens,
    );
    for (const name of ['mirror-rule', 'reach-window-hint']) {
      expect(variant(name).policy.generation).toEqual(PRODUCTION_CLIP_POLICY.generation);
    }
  });

  it('never send media_resolution, which the compatibility endpoint refused in R0', () => {
    for (const { policy } of CLIP_POLICY_VARIANTS) {
      expect(Object.keys(policy.generation)).toEqual(['max_tokens', 'reasoning_effort']);
      const request = clipReadingRequest(MODEL, FRAMES, { policy, reach: REACH });
      expect(JSON.stringify(request)).not.toContain('media_resolution');
    }
  });

  it('are each read under a policy id of their own', () => {
    const policies = [PRODUCTION_CLIP_POLICY, ...CLIP_POLICY_VARIANTS.map(({ policy }) => policy)];
    const ids = policies.map((policy) => clipPolicyId(MODEL, SAMPLING, true, policy));
    expect(new Set(ids).size).toBe(policies.length);
  });

  it('say the reach window only where the hint does', () => {
    const [prompt] = clipReadingRequest(MODEL, FRAMES, {
      policy: variant('reach-window-hint').policy,
      reach: REACH,
    }).content;
    expect(prompt?.type === 'text' ? prompt.text : '').toContain(
      'A hand reached into the storage area from t=0.3s to t=1.3s.',
    );
    for (const name of ['mirror-rule', 'reasoning-effort-medium', 'reasoning-effort-high']) {
      const { policy } = variant(name);
      expect(clipReadingRequest(MODEL, FRAMES, { policy, reach: REACH })).toEqual(
        clipReadingRequest(MODEL, FRAMES, { policy }),
      );
    }
  });

  it('each read with the room list too, needing only the clip’s reach from the route', () => {
    // The request the shipped Helper always asks for. Promoting a variant changes
    // nothing here beyond the route handing both builders body.reach.
    const production = catalogClipPolicyId(MODEL, SAMPLING, CATALOG);
    const ids = new Set([production]);
    for (const { policy } of CLIP_POLICY_VARIANTS) {
      ids.add(catalogClipPolicyId(MODEL, SAMPLING, CATALOG, policy));
      const request = catalogClipReadingRequest(MODEL, FRAMES, CATALOG, { policy, reach: REACH });
      expect(request.generation).toEqual(policy.generation);
      expect(JSON.stringify(request.content[0])).not.toContain('{reach_');
    }
    expect(ids.size).toBe(CLIP_POLICY_VARIANTS.length + 1);
  });

  it('are imported by no production module, so no route can ever send one', () => {
    // Only tests may import the variants: nothing under app/api/** (the routes that
    // talk to Gemini) can then reach them, directly or through another module.
    const routes = sources(join(WEB, 'app', 'api'));
    expect(routes.length).toBeGreaterThan(40);
    const offenders = sources(WEB)
      .filter((path) => IMPORTS_VARIANTS.test(readFileSync(path, 'utf8')))
      .map((path) => relative(WEB, path).replaceAll('\\', '/'));
    expect(offenders).toEqual([]);
  });

  it('would catch an import of them', () => {
    for (const line of [
      "import { CLIP_POLICY_VARIANTS } from '@/lib/vision/clip-recognition-variants';",
      "export * from './clip-recognition-variants';",
      "const v = await import('../vision/clip-recognition-variants.ts');",
      "import '@/lib/vision/clip-recognition-variants';",
    ]) {
      expect(IMPORTS_VARIANTS.test(line)).toBe(true);
    }
    expect(IMPORTS_VARIANTS.test("import { clipReadingRequest } from './clip-recognition';")).toBe(
      false,
    );
  });
});
