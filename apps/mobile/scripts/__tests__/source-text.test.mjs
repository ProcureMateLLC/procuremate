import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

/** Walk TypeScript source and name every file/line with a replacement character. */
export async function assertCleanSourceText(root) {
  const failures = [];
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(filename);
      else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
        const lines = (await readFile(filename, 'utf8')).split(/\r?\n/);
        lines.forEach((line, index) => {
          if (line.includes('\uFFFD'))
            failures.push(`${path.relative(root, filename)}:${index + 1}`);
        });
      }
    }
  }
  await walk(root);
  assert.deepEqual(failures, [], `Replacement characters in source:\n${failures.join('\n')}`);
}

test('the source-text walker reports planted replacement characters with file and line', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mobile-source-text-'));
  try {
    await mkdir(path.join(root, 'nested'));
    await writeFile(path.join(root, 'nested', 'broken.tsx'), 'const ok = 1;\n// \uFFFD\n');
    await assert.rejects(assertCleanSourceText(root), /nested[\\/]broken\.tsx:2/);
    await writeFile(path.join(root, 'nested', 'broken.tsx'), 'const label = "Supply · 5m ago";\n');
    await writeFile(path.join(root, 'ignored.txt'), '\uFFFD');
    await assertCleanSourceText(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('shipped mobile TypeScript has no replacement characters', async () => {
  await assertCleanSourceText(fileURLToPath(new URL('../../src', import.meta.url)));
});
