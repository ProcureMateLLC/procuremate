import { describe, it, expect } from 'vitest';
import { STYLESHEETS, cssRules, inShellSources, isCoreRule, values } from './css-source';

/**
 * One type scale.
 *
 * There were 406 font-size declarations in design.css spelling 33 different
 * sizes, 89 of them below 12px, and weights that included 620, 640, 650, 740,
 * 750 and 900. Eight text styles replace them. Migrated screens may use only
 * the styles; everything else is held by budgets that can only go down.
 */
const { design, extras } = STYLESHEETS;
const sheets = [design, extras];
const rules = sheets.flatMap((css) => cssRules(css));

const STYLES: [string, string][] = [
  ['large-title', '800 34px/40px'],
  ['title', '800 28px/34px'],
  ['title-2', '700 22px/28px'],
  ['headline', '700 17px/22px'],
  ['body', '500 15px/22px'],
  ['callout', '500 14px/20px'],
  ['footnote', '500 13px/18px'],
  ['caption', '700 12px/16px'],
];

const TRACKING: [string, string][] = [
  ['large-title', '-0.025em'],
  ['title', '-0.02em'],
  ['title-2', '-0.015em'],
  ['caption', '0.02em'],
];

/** Measured when the scale landed (Phase 1, PR 1). Lower these; never raise them. */
const RAW_FONT_SIZE_BUDGET = 448;
const SUB_12_BUDGET = 89;
const SUB_12_INLINE_BUDGET = 40;
const INLINE_FONT_SIZE_BUDGET = 299;
/** Every raw size value in use when the scale landed. No new ones. */
const LEGACY_SIZES: string[] = [
  '0.92em',
  '1.08em',
  '1.15em',
  '1em',
  '9.5px',
  '10px',
  '10.5px',
  '11px',
  '11.5px',
  '12px',
  '12.5px',
  '13px',
  '13.5px',
  '14px',
  '14.5px',
  '15px',
  '16px',
  '16.5px',
  '17px',
  '18px',
  '20px',
  '21px',
  '22px',
  '23px',
  '24px',
  '26px',
  '28px',
  '30px',
  '35px',
  '38px',
  'clamp(22px, 2.4vw, 30px)',
];

function token(name: string): string {
  return design.match(new RegExp(`${name}:\\s*([^;]*);`))?.[1]?.trim() ?? '';
}

function rawFontSizes(): string[] {
  return rules
    .filter((r) => !isCoreRule(r.selector))
    .flatMap((r) => values(r.body, 'font-size'))
    .filter((v) => v !== 'inherit' && !v.startsWith('var('));
}

describe('one type scale', () => {
  it.each(STYLES)('defines --pm-font-%s', (name, value) => {
    const defined = token(`--pm-font-${name}`);
    expect(defined.startsWith(`${value} `), `--pm-font-${name} is "${defined}"`).toBe(true);
    expect(defined).toContain('var(--font-manrope)');
  });

  it.each(TRACKING)('defines --pm-tracking-%s', (name, value) => {
    expect(token(`--pm-tracking-${name}`)).toBe(value);
  });

  it('has a .pm-type-* class for each style and .pm-num', () => {
    for (const [name] of STYLES) {
      const rule = rules.find((r) => r.selector === `.pm-type-${name}`);
      expect(rule, `.pm-type-${name} is missing`).toBeDefined();
      expect(values(rule?.body ?? '', 'font')).toEqual([`var(--pm-font-${name})`]);
    }
    const num = rules.find((r) => r.selector === '.pm-num');
    expect(values(num?.body ?? '', 'font-variant-numeric')).toEqual(['tabular-nums']);
    // `font` resets font-variant-numeric, so .pm-num must come after the styles
    // for `class="pm-type-title pm-num"` to keep its tabular figures.
    const lastStyle = Math.max(...STYLES.map(([n]) => design.indexOf(`.pm-type-${n} {`)));
    expect(design.indexOf('.pm-num {')).toBeGreaterThan(lastStyle);
  });

  it('uses only weights 400, 500, 600, 700 and 800', () => {
    const odd = rules
      .flatMap((r) => values(r.body, 'font-weight'))
      .filter((w) => !['400', '500', '600', '700', '800', 'inherit', 'normal'].includes(w));
    expect(odd).toEqual([]);
  });

  it('sets type in core rules only through the text styles', () => {
    for (const rule of rules.filter((r) => isCoreRule(r.selector))) {
      expect(values(rule.body, 'font-size'), rule.selector).toEqual([]);
      for (const font of values(rule.body, 'font')) {
        expect(font, rule.selector).toMatch(/^(var\(--pm-font-[\w-]+\)|inherit)$/);
      }
      for (const ls of values(rule.body, 'letter-spacing')) {
        expect(ls, rule.selector).toMatch(/^(var\(--pm-tracking-[\w-]+\)|0|normal)$/);
      }
    }
  });

  it('lets raw font sizes only go down', () => {
    expect(rawFontSizes().length).toBeLessThanOrEqual(RAW_FONT_SIZE_BUDGET);
  });

  it('adds no new raw size values', () => {
    const fresh = [...new Set(rawFontSizes())].filter((v) => !LEGACY_SIZES.includes(v));
    expect(fresh).toEqual([]);
  });

  it('lets text below 12px only go down', () => {
    const sub12 = rawFontSizes().filter((v) => /^[\d.]+px$/.test(v) && parseFloat(v) < 12);
    expect(sub12.length).toBeLessThanOrEqual(SUB_12_BUDGET);
    const inline = inShellSources().flatMap((s) =>
      [...s.text.matchAll(/fontSize:\s*['"]?(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1])),
    );
    expect(inline.filter((n) => n < 12).length).toBeLessThanOrEqual(SUB_12_INLINE_BUDGET);
  });

  it('lets inline fontSize only go down', () => {
    const count = inShellSources().reduce(
      (n, s) => n + (s.text.match(/fontSize:\s*['"]?\d/g)?.length ?? 0),
      0,
    );
    expect(count).toBeLessThanOrEqual(INLINE_FONT_SIZE_BUDGET);
  });
});
