import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

// Node 24 can load TypeScript configs natively after a Next dev restart.
// A CJS require inside this ESM config crashes the server in that path.
test('Tailwind config loads through the native module loader', () => {
  const configUrl = new URL('../apps/web/tailwind.config.ts', import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      const { default: config } = await import(${JSON.stringify(configUrl)});
      if (config.plugins.length !== 1 || typeof config.plugins[0]?.handler !== 'function') {
        throw new Error('The animation plugin must stay enabled');
      }
    `,
    ],
    { encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});
