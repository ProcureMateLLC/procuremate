import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

const ALIAS = {
  '@': path.resolve(__dirname, '.'),
  '@procuremate/shared-types': path.resolve(__dirname, '../../packages/shared-types/src/index.ts'),
  // Next's `import 'server-only'` marker has no resolvable module in the
  // node test runner; stub it so server-only modules' pure helpers are testable.
  'server-only': path.resolve(__dirname, './tests/server-only-stub.ts'),
};

const INCLUDE = [
  'tests/unit/**/*.test.{ts,tsx}',
  'lib/**/__tests__/**/*.test.{ts,tsx}',
  'app/api/**/__tests__/**/*.test.{ts,tsx}',
  'app/auth/**/__tests__/**/*.test.{ts,tsx}',
  'app/\\(app\\)/**/__tests__/**/*.test.{ts,tsx}',
  'components/**/__tests__/**/*.test.{ts,tsx}',
];

/**
 * The tests that genuinely need a browser: everything that renders a component
 * (`.tsx`), plus the five `.ts` files that reach for a browser global —
 * `document`, `window`, `navigator`, or `localStorage` — directly.
 *
 * WHY THIS SPLIT EXISTS. A single `environment: 'jsdom'` made all ~458 files
 * build a DOM, and constructing those environments was the largest single cost
 * in the run — 425s of cumulative worker time, more than transform, setup,
 * import, and the assertions themselves combined. That barely shows on a
 * many-core laptop (43s wall clock) and dominates a CI runner with a fraction
 * of the cores, where the same suite took 9m37s and was over half the whole
 * pipeline's critical path. Only ~18% of the files ever touch a DOM.
 *
 * This list stays honest on its own: a `.ts` test that starts using `document`
 * fails with `document is not defined` rather than silently passing, so the
 * failure names its own fix.
 */
const DOM_TESTS = [
  '**/*.test.tsx',
  'lib/invoices/__tests__/data-file.test.ts',
  'lib/observability/__tests__/scrub.test.ts',
  'app/api/invoices/extract/__tests__/route.test.ts',
  'components/buy/__tests__/restock-cart.test.ts',
  'tests/unit/platform.test.ts',
];

// Not `as const`: vitest's ProjectConfig wants a mutable `string[]` for
// setupFiles, and a readonly tuple fails to assign.
const shared = {
  globals: true,
  setupFiles: ['./tests/setup.ts'],
};

export default defineConfig({
  plugins: [react()],
  test: {
    projects: [
      {
        plugins: [react()],
        resolve: { alias: ALIAS },
        test: {
          ...shared,
          name: 'node',
          environment: 'node',
          include: INCLUDE,
          exclude: DOM_TESTS,
        },
      },
      {
        plugins: [react()],
        resolve: { alias: ALIAS },
        test: { ...shared, name: 'dom', environment: 'jsdom', include: DOM_TESTS },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'json-summary', 'html'],
      include: ['lib/**/*.{ts,tsx}', 'components/**/*.{ts,tsx}'],
      exclude: ['**/*.d.ts', '**/*.config.*', 'tests/**'],
      // Baseline+ratchet floors, set ~2 pts below measured. Raise these
      // deliberately over time; never lower them to make a red build pass.
      //
      // Ratcheted 2026-07-27: measured 56.50 / 52.16 / 52.25 / 57.86, up from
      // the 2026-07-20 baseline of 52.40 / 47.77 / 47.63 / 53.55. The floors
      // had not moved with it, so ~6 points of slack had accumulated.
      thresholds: {
        statements: 54,
        branches: 50,
        functions: 50,
        lines: 55,

        // Per-directory floors for the money path. A global floor cannot
        // protect these: measured 2026-07-27 they sit at ~85% statements while
        // the global floor is 54%, spread over ~600 files. `lib/inventory`
        // could lose 25 points of coverage — every branch of `decideReorder`,
        // say — and the global gate would still pass, because the loss is
        // diluted. These floors are set ~3 points under measured, same ratchet
        // rule as above.
        //
        // Verified to actually bind: raising one of these above its measured
        // value fails `test:ci` naming the glob. An unmatched glob is silently
        // ignored by vitest, so re-run that check if these paths ever move.
        //
        // lib/inventory measured 85.40 / 77.30 / 91.23 / 88.34
        // lib/ai-credit measured 100 / 90.19 / 100 / 100 — the newest money path:
        // pricing, the derived balance, the gate, and the ledger writer.
        'lib/ai-credit/**': { statements: 97, branches: 87, functions: 97, lines: 97 },
        'lib/inventory/**': { statements: 82, branches: 74, functions: 88, lines: 85 },
        // lib/buy measured 85.47 / 76.90 / 91.46 / 87.37
        'lib/buy/**': { statements: 82, branches: 73, functions: 88, lines: 84 },
        // lib/pricing measured 72.22 / 67.02 / 75.68 / 74.70 — lowest of the
        // three, and the one that turns research into a number someone pays.
        'lib/pricing/**': { statements: 69, branches: 64, functions: 72, lines: 71 },
      },
    },
  },
  resolve: { alias: ALIAS },
});
