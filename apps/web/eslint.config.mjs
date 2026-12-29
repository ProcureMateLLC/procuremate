// Flat config (ESLint 9). Replaces .eslintrc.js: `next lint` is deprecated and
// is removed in Next.js 16, so we invoke eslint directly. FlatCompat reuses the
// EXACT same shareable configs the old .eslintrc.js extended
// (next/core-web-vitals + the typed @typescript-eslint presets) so lint
// behavior is unchanged — same rules, same warnings, same errors.
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FlatCompat } from '@eslint/eslintrc';

const __dirname = dirname(fileURLToPath(import.meta.url));
const compat = new FlatCompat({ baseDirectory: __dirname });

/** Project-local rule overrides — mirrors the `rules` block of the old config. */
const projectRules = {
  '@typescript-eslint/no-explicit-any': 'error',
  '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
  '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
  '@typescript-eslint/no-floating-promises': 'error',
  '@typescript-eslint/await-thenable': 'error',
  'no-console': ['warn', { allow: ['warn', 'error'] }],
  'prefer-const': 'error',
  'no-var': 'error',

  // The `no-unsafe-*` family is tracked debt — promote to `error` once every
  // external boundary (fetch JSON, Supabase RPC return, JSON.parse) is
  // runtime-validated with zod (see lib/validation/*). Warnings keep the signal
  // visible without blocking CI.
  '@typescript-eslint/no-unsafe-assignment': 'warn',
  '@typescript-eslint/no-unsafe-member-access': 'warn',
  '@typescript-eslint/no-unsafe-argument': 'warn',
  '@typescript-eslint/no-unsafe-call': 'warn',
  '@typescript-eslint/no-unsafe-return': 'warn',

  // Gated tables (migration 0031) — direct writes are REVOKE'd at the DB layer.
  // Use the typed RPC wrappers in lib/inventory/writes.ts instead.
  'no-restricted-syntax': [
    'error',
    {
      selector:
        'CallExpression[callee.property.name=/^(insert|update|delete|upsert)$/]' +
        "[callee.object.callee.property.name='from']" +
        '[callee.object.arguments.0.value=/^(inventory_items|inventory_changes|recommendations|inventory_conflicts|reorder_threshold_proposals|item_identifiers|org_settings|role_capabilities)$/]',
      message:
        'Direct write to a gated table. Use the corresponding RPC in lib/inventory/writes.ts.',
    },
  ],

  // The RLS bypass must be visible at its import site. `createServiceRoleClient`
  // used to be re-exported from lib/supabase/server.ts alongside the ordinary
  // user-scoped `createClient`, which produced import lines where the bypass and
  // the safe client were indistinguishable in review. Roughly 50 call sites use
  // the service-role client and every one of them is responsible for its own
  // tenant scoping, because RLS is not there to catch a missing
  // `organization_id` predicate. Keeping the import path distinct is what makes
  // "this route bypasses RLS" legible in a diff.
  'no-restricted-imports': [
    'error',
    {
      paths: [
        {
          name: '@/lib/supabase/server',
          importNames: ['createServiceRoleClient'],
          message:
            'Import createServiceRoleClient from @/lib/supabase/service. It bypasses RLS, ' +
            'so the import path must make that visible in review.',
        },
      ],
    },
  ],
};

export default [
  {
    ignores: [
      '.next/',
      'out/',
      'node_modules/',
      // Next.js-generated declaration file — not linted by `next lint` either.
      'next-env.d.ts',
      'public/sw.js',
      'public/workbox-*.js',
      'next.config.js',
      'postcss.config.js',
      'tailwind.config.ts',
      'vitest.config.ts',
      'playwright.config.ts',
      'eslint.config.mjs',
      'tests/',
    ],
  },
  // Next.js rules (Core Web Vitals) — applies broadly, like `next lint` did.
  ...compat.extends('next/core-web-vitals'),
  // Type-checked @typescript-eslint presets + our overrides. Scoped to TS files
  // only: parserOptions.project requires every linted file to be in the
  // tsconfig, and plain JS/MJS config files are not.
  ...compat
    .extends(
      'plugin:@typescript-eslint/recommended-type-checked',
      'plugin:@typescript-eslint/stylistic-type-checked',
    )
    .map((config) => ({ ...config, files: ['**/*.ts', '**/*.tsx'] })),
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.json',
        tsconfigRootDir: __dirname,
      },
    },
    rules: projectRules,
  },
];
