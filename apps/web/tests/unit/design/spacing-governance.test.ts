import { describe, it, expect } from 'vitest';
import { STYLESHEETS, cssRules, isCoreRule, values } from './css-source';

/**
 * A 4px spacing scale.
 *
 * Of 1,128 spacing declarations, 41.5% sat on a 4px step. The scale is
 * numbered the way Tailwind numbers its spacing, so `p-4` and
 * `var(--pm-space-4)` are the same 16px. Migrated screens use only the scale;
 * the rest is held by a budget that can only go down.
 */
const { design, extras } = STYLESHEETS;
const rules = [design, extras].flatMap((css) => cssRules(css));

const SCALE: [number, number][] = [
  [1, 4],
  [2, 8],
  [3, 12],
  [4, 16],
  [6, 24],
  [8, 32],
  [12, 48],
];
const ON_GRID = new Set([0, 1, 2, 4, 8, 12, 16, 24, 32, 48]);
const SPACING =
  /^(padding|margin)(-(top|right|bottom|left|inline|block)(-(start|end))?)?$|^(gap|row-gap|column-gap|inset)$/;

/** Measured when the scale landed (Phase 1, PR 1). Lower it; never raise it. */
const OFF_GRID_BUDGET = 719;

/** Split a value on top-level whitespace, keeping `calc(...)` and `var(...)` whole. */
function parts(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of value.trim()) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (/\s/.test(ch) && depth === 0) {
      if (current) out.push(current);
      current = '';
    } else current += ch;
  }
  if (current) out.push(current);
  return out;
}

function onScale(part: string): boolean {
  if (/^(0|auto|-?[12]px)$/.test(part)) return true;
  if (/^var\(--pm-space-\d+\)$/.test(part)) return true;
  if (part.startsWith('calc(')) {
    const inner = part.slice(5, -1);
    const vars = [...inner.matchAll(/var\(([^)]*)\)/g)].map((m) => m[1] ?? '');
    const px = [...inner.replace(/var\([^)]*\)/g, '').matchAll(/(\d+(?:\.\d+)?)px/g)];
    return (
      vars.every((v) => /^--pm-space-\d+$/.test(v)) &&
      px.every((m) => ['0', '1', '2'].includes(m[1] ?? ''))
    );
  }
  return false;
}

function spacingValues(core: boolean): string[] {
  return rules
    .filter((r) => isCoreRule(r.selector) === core)
    .flatMap((r) => values(r.body, SPACING));
}

describe('a 4px spacing scale', () => {
  it('defines the 4px scale', () => {
    const defined = [...design.matchAll(/--pm-space-(\d+):\s*([^;]*);/g)].map((m) => [
      Number(m[1]),
      m[2]?.trim(),
    ]);
    expect(defined).toEqual(SCALE.map(([n, px]) => [n, `${px}px`]));
    expect(design).not.toMatch(/(?<![\w-])--gap:/);
  });

  it('spaces core rules only from the scale', () => {
    const offenders = spacingValues(true).filter((v) => !parts(v).every(onScale));
    expect(offenders).toEqual([]);
  });

  it('lets off-grid spacing only go down', () => {
    const offGrid = spacingValues(false).flatMap((v) =>
      [...v.replace(/var\([^)]*\)/g, '').matchAll(/(-?\d+(?:\.\d+)?)px/g)]
        .map((m) => Math.abs(Number(m[1])))
        .filter((n) => !ON_GRID.has(n)),
    );
    expect(offGrid.length).toBeLessThanOrEqual(OFF_GRID_BUDGET);
  });
});
