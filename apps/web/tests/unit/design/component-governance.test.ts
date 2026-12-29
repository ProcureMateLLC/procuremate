import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { STYLESHEETS, WEB_ROOT, cssRules, inShellSources } from './css-source';

/**
 * One way to do each thing.
 *
 * When a component replaces a set of classes, the classes go with it, so the
 * next screen cannot pick the old spelling by accident.
 */
const { design, extras } = STYLESHEETS;
const selectors = [design, extras].flatMap((css) => cssRules(css).map((r) => r.selector));

/** Every class name written in a `className` attribute of the shell sources. */
function classNamesBySource(): { path: string; classes: Set<string> }[] {
  return inShellSources().map((s) => {
    const classes = new Set<string>();
    for (const m of s.text.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\}|\{'([^']*)'\})/g)) {
      for (const cls of (m[1] ?? m[2] ?? m[3] ?? '').split(/[\s${}]+/)) if (cls) classes.add(cls);
    }
    return { path: s.path, classes };
  });
}

const RETIRED_HEADER_CLASSES = [
  'pm-topbar',
  'pm-h1',
  'pm-h1-sub',
  'pm-title',
  'pm-subtitle',
  'pm-home-hero-title',
  'pm-home-hero-sub',
  'cam-page-back',
  'cam-back-link',
  'rep-back',
];

const CORE_PAGES = [
  'dashboard',
  'inventory',
  'inventory/review',
  'inventory/[id]',
  'buy',
  'timeline',
  'settings',
];

describe('one page header', () => {
  it('has one page header', () => {
    for (const cls of RETIRED_HEADER_CLASSES) {
      const re = new RegExp(`\\.${cls}(?![\\w-])`);
      expect(
        selectors.filter((s) => re.test(s)),
        `.${cls} is still styled`,
      ).toEqual([]);
      const users = classNamesBySource()
        .filter((s) => s.classes.has(cls))
        .map((s) => s.path);
      expect(users, `${cls} is still used`).toEqual([]);
    }
  });

  it('paints no decorative glows', () => {
    // The aqua blobs behind every page header and Home, and the violet bloom on
    // glass cards, read as decoration competing with the one thing to do.
    expect(design).not.toMatch(/radial-gradient\(/);
    const extrasGlows = cssRules(extras).filter((r) => /radial-gradient\(/.test(r.body));
    expect(extrasGlows.map((r) => r.selector)).toEqual(['.room-qr-mat']);
    const gettingStarted = readFileSync(
      join(WEB_ROOT, 'components', 'design', 'getting-started.tsx'),
      'utf8',
    );
    expect(gettingStarted).not.toMatch(/radial-gradient/);
  });

  it.each(CORE_PAGES)('gives the %s page an h1 through PageHeader', (page) => {
    // The page, or a component in its own folder (Home's hero, Settings'
    // client), renders the one header.
    const dir = join(WEB_ROOT, 'app', '(app)', page);
    const own = readdirSync(dir).filter((f) => /\.tsx$/.test(f) && !/\.test\./.test(f));
    const renders = own.some((f) => /<PageHeader\b/.test(readFileSync(join(dir, f), 'utf8')));
    expect(renders, `${page} renders no PageHeader`).toBe(true);
  });
});
