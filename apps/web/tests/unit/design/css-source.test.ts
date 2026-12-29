import { describe, it, expect } from 'vitest';
import { contrast, cssRules, inShellSources, isCoreRule, themeHex, values } from './css-source';

describe('css-source readers', () => {
  it('returns rules nested in @media', () => {
    const rules = cssRules('@media (max-width: 900px) { .a { font-size: 10px; } }');
    expect(rules.map((r) => ({ selector: r.selector, body: r.body.trim() }))).toEqual([
      { selector: '.a', body: 'font-size: 10px;' },
    ]);
  });

  it('ignores commented-out rules', () => {
    const rules = cssRules('/* .x { color: red } */ .y { color: blue; }');
    expect(rules.map((r) => r.selector)).toEqual(['.y']);
  });

  it('reads one property out of a rule body', () => {
    expect(values(' padding: 4px; padding-top: 8px; color: red ', 'padding')).toEqual(['4px']);
    expect(values(' padding: 4px; padding-top: 8px; ', /^padding/)).toEqual(['4px', '8px']);
  });

  it('knows which rules belong to migrated screens', () => {
    expect(isCoreRule('.pm-page-head-title:hover')).toBe(true);
    expect(isCoreRule("[data-theme='dark'] .pm-back-link")).toBe(true);
    expect(isCoreRule('.pm-pagination')).toBe(false);
  });

  it('separates light tokens from dark ones and follows aliases', () => {
    const { light, dark } = themeHex(
      ":root { --a: #ffffff; --b: var(--a); --c: #123; } [data-theme='dark'] { --a: #000000; }",
    );
    expect(light.get('--a')).toBe('#ffffff');
    expect(light.get('--b')).toBe('#ffffff');
    expect(light.get('--c')).toBe('#112233');
    expect(dark.get('--a')).toBe('#000000');
    expect(dark.get('--b')).toBe('#000000');
    expect(dark.get('--c')).toBe('#112233');
  });

  it('computes WCAG contrast', () => {
    expect(Math.round(contrast('#ffffff', '#000000'))).toBe(21);
    expect(contrast('#777777', '#777777')).toBe(1);
  });

  it('reads the app shell sources but not tests or the marketing page', () => {
    const paths = inShellSources().map((s) => s.path);
    expect(paths.some((p) => p.startsWith('app/(app)/'))).toBe(true);
    expect(paths.some((p) => p.startsWith('components/'))).toBe(true);
    expect(paths.some((p) => p.includes('home-redesign'))).toBe(false);
    expect(paths.some((p) => p.includes('__tests__') || p.includes('.test.'))).toBe(false);
  });
});
