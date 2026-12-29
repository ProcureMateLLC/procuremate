import { defineConfig } from 'vitest/config';
import path from 'path';

/**
 * Zinc CONTRACT tests — real calls to Zinc's sandbox through the real ordering
 * client and adapter. Deliberately outside the default vitest projects (they
 * need a network and a sandbox key); run via `npm run test:zinc-contract` and
 * the `zinc-contract.yml` workflow. See tests/zinc-contract/README.md.
 */
export default defineConfig({
  test: {
    name: 'zinc-contract',
    environment: 'node',
    include: ['tests/zinc-contract/**/*.contract.test.ts'],
    // Up to 150 s polling, plus the production client's bounded request retries
    // for placement and the last read. Terminal status assertions stay strict.
    testTimeout: 360_000,
    hookTimeout: 60_000,
    // One file, sequential — the tests share one sandbox key and one wallet.
    fileParallelism: false,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
      'server-only': path.resolve(__dirname, './tests/server-only-stub.ts'),
    },
  },
});
