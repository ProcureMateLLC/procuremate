import { describe, it, expect } from 'vitest';
import { STYLESHEETS, contrast, cssRules, inShellSources, themeHex, values } from './css-source';

/**
 * One text colour family.
 *
 * There were four: `--ink*` (navy-tinted, from the v4 shell), `--pm-ink*`
 * (neutral grey, from the aqua redesign), `--pm-ink-300…900` (the add-item
 * sheet, with no dark values) and Tailwind's `text-navy*`, which never flips in
 * dark mode. Titles came out in a different colour depending on which class a
 * page happened to use. Now there is one set, navy-tinted, and it has a dark
 * value for every step.
 */
const { design, extras, globals } = STYLESHEETS;
const { light, dark } = themeHex(design);

function hex(theme: Map<string, string>, token: string): string {
  if (token.startsWith('#')) return token;
  const value = theme.get(token);
  expect(value, `${token} has no hex value`).toBeDefined();
  return value ?? '#000000';
}

const INK = ['--pm-ink', '--pm-ink-2', '--pm-ink-3'];

describe('one text colour family', () => {
  it('defines one text family', () => {
    expect(INK.map((t) => light.get(t))).toEqual(['#0b1733', '#4b5772', '#5f6984']);
    expect(INK.map((t) => dark.get(t))).toEqual(['#f2f5fb', '#aeb9d8', '#8090b4']);
  });

  it.each(INK)('%s clears 4.5:1 on every light surface', (token) => {
    for (const surface of [
      '#ffffff',
      '--pm-surface',
      '--pm-bg',
      '--pm-warn-bg',
      '--pm-aqua-soft',
      '--pm-line-soft',
    ]) {
      const ratio = contrast(hex(light, token), hex(light, surface));
      expect(ratio, `${token} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(INK)('%s clears 4.5:1 on every dark surface', (token) => {
    for (const surface of ['--pm-bg', '--pm-surface', '--pm-elev']) {
      const ratio = contrast(hex(dark, token), hex(dark, surface));
      expect(ratio, `${token} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('has retired the legacy ink names', () => {
    for (const [name, css] of [
      ['design.css', design],
      ['design-extras.css', extras],
      ['globals.css', globals],
    ] as const) {
      for (const re of [
        /(?<![\w-])--ink(-\d)?:/,
        /--pm-ink-1:/,
        /--pm-ink-\d{3}:/,
        /--accent-ink:/,
        /var\(--ink\b/,
        /var\(--pm-ink-\d{3}/,
      ]) {
        expect(css, `${name} still has ${re}`).not.toMatch(re);
      }
    }
    const offenders = inShellSources()
      .filter((s) => /var\(--ink\b|var\(--pm-ink-\d{3}|--pm-ink-1\b/.test(s.text))
      .map((s) => s.path);
    expect(offenders).toEqual([]);
  });

  it('keeps globals.css copies equal to design.css', () => {
    // Auth pages load only globals.css, so its copy of the scale is what they
    // render. #1168 fixed the in-app greys and missed these.
    const copies = themeHex(globals).light;
    const checked: string[] = [];
    for (const [token, value] of copies) {
      if (!token.startsWith('--pm-')) continue;
      expect(value, `${token} differs from design.css`).toBe(light.get(token));
      checked.push(token);
    }
    expect(checked).toEqual(expect.arrayContaining(INK));
  });

  it('keeps light ink on the surfaces that stay white in dark mode', () => {
    // The edit sheet's sections and price spotlight are white in both themes, so
    // text there must not use the flipping ink: in dark it would be #f2f5fb on
    // white. The plate ink is the light family, pinned.
    const islands = /^\.ai-(sec|price-(title|help)|unit-note|mate-input option)\b/;
    const offenders = cssRules(extras)
      .filter((r) => islands.test(r.selector))
      .filter((r) => values(r.body, 'color').some((c) => /var\(--pm-ink/.test(c)))
      .map((r) => r.selector);
    expect(offenders).toEqual([]);
    expect(light.get('--pm-plate-ink')).toBe(light.get('--pm-ink'));
    expect(light.get('--pm-plate-ink-2')).toBe(light.get('--pm-ink-2'));
    expect(dark.get('--pm-plate-ink')).toBe(light.get('--pm-ink'));
  });

  it('uses no fixed navy text inside the app shell', () => {
    // `text-navy` is a Tailwind colour that never flips: 1.01:1 on the dark
    // background. `text-ink` follows the theme.
    const offenders = inShellSources()
      .filter((s) => s.path.startsWith('app/(app)/') && /\btext-navy\b/.test(s.text))
      .map((s) => s.path);
    expect(offenders).toEqual([]);
  });
});
