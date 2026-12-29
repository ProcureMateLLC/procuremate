import { defineConfig } from 'vitest/config';
import path from 'path';

/**
 * Stripe CONTRACT tests — real calls to Stripe TEST mode with the exact params
 * production sends. Deliberately outside the default vitest projects (they need
 * a network + `STRIPE_TEST_SECRET_KEY`); run via `npm run test:stripe-contract`
 * and the `stripe-contract.yml` workflow. See tests/stripe-contract/README.md.
 */
export default defineConfig({
  test: {
    name: 'stripe-contract',
    environment: 'node',
    include: ['tests/stripe-contract/**/*.contract.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // One file, sequential — the tests share a customer and clean up after
    // themselves; parallel workers would race on the sandbox.
    fileParallelism: false,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
      'server-only': path.resolve(__dirname, './tests/server-only-stub.ts'),
    },
  },
});
