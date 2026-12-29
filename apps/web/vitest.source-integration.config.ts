import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Explicit local integration command; never falls back to a hosted environment.
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
      '@procuremate/shared-types': path.resolve(
        __dirname,
        '../../packages/shared-types/src/index.ts',
      ),
      'server-only': path.resolve(__dirname, './tests/server-only-stub.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/source-integration/**/*.test.ts'],
    testTimeout: 60000,
    hookTimeout: 60000,
    fileParallelism: false,
  },
});
