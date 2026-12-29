import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// This is the image used by supabase@2.109.1. Update the workflow cache key
// with either pin; never load a floating or differently versioned image.
export const META_IMAGE = 'public.ecr.aws/supabase/postgres-meta:v0.96.6';
// The pinned CLI also resolves this official mirror (utils.GetRegistryImageUrls).
const META_MIRROR = 'ghcr.io/supabase/postgres-meta:v0.96.6';
const RETRY_DELAYS = [30000, 90000, 180000];
const runCommand = (command, args) =>
  spawnSync(command, args, { encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024 });

export async function prepareMetaImage(
  archive,
  {
    run = runCommand,
    exists = existsSync,
    sleep = setTimeout,
    log = (message) => process.stdout.write(`${message}\n`),
  } = {},
) {
  let available = run('docker', ['image', 'inspect', META_IMAGE]).status === 0;
  let restored = false;
  if (!available && exists(archive)) {
    const loaded = run('docker', ['load', '--input', archive]);
    available = loaded.status === 0 && run('docker', ['image', 'inspect', META_IMAGE]).status === 0;
    restored = available;
    if (!available)
      log('Cached postgres-meta image could not be loaded; fetching the pinned image.');
  }
  if (!available) {
    let throttleRetries = 0;
    let otherRetries = 0;
    for (;;) {
      const result = run('docker', ['pull', META_IMAGE]);
      if (result.status === 0) break;
      const throttled = /toomanyrequests|too many requests|data limit exceeded/i.test(
        result.stderr ?? '',
      );
      if (throttled) {
        log('postgres-meta ECR throttled; trying the official same-version GHCR mirror.');
        const mirrored = run('docker', ['pull', META_MIRROR]);
        if (mirrored.status === 0) {
          const tagged = run('docker', ['tag', META_MIRROR, META_IMAGE]);
          if (tagged.status !== 0)
            throw new Error(
              `Could not tag postgres-meta mirror: ${tagged.stderr ?? tagged.status}`,
            );
          break;
        }
      }
      const retry = throttled ? throttleRetries++ : otherRetries++;
      if (retry >= (throttled ? RETRY_DELAYS.length : 1)) {
        throw new Error(
          `postgres-meta registry pull failed: ${result.error?.message ?? result.stderr ?? result.status}`,
        );
      }
      const delay = throttled ? RETRY_DELAYS[retry] : RETRY_DELAYS[0];
      log(
        `postgres-meta registry ${throttled ? 'throttled' : 'pull failed'}; retry ${retry + 1} in ${delay / 1000}s.`,
      );
      await sleep(delay);
    }
  }
  if (!restored) {
    const saved = run('docker', ['save', '--output', archive, META_IMAGE]);
    if (saved.status !== 0)
      throw new Error(`Could not cache postgres-meta: ${saved.stderr ?? saved.status}`);
  }
}

export async function generateTypes(
  output,
  port,
  { run = runCommand, write = writeFile, remove = rm, rename: publish = rename } = {},
) {
  if (!/^\d+$/.test(port ?? '') || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('PGPORT must name the ephemeral local Postgres port');
  }
  await remove(output, { force: true });
  await remove(`${output}.partial`, { force: true });
  const result = run('npx', [
    '--yes',
    'supabase@2.109.1',
    'gen',
    'types',
    '--lang',
    'typescript',
    '--db-url',
    `postgresql://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`,
    '--schema',
    'public',
  ]);
  // Schema and generator failures are real failures, never retries or stale types.
  if (result.status !== 0)
    throw new Error(
      `Type generation failed: ${result.error?.message ?? result.stderr ?? result.status}`,
    );
  if (!/^export type Database\s*=/m.test(result.stdout ?? '')) {
    throw new Error('Type generation returned no Database type');
  }
  await write(`${output}.partial`, `${result.stdout.trimEnd()}\n`);
  await publish(`${output}.partial`, output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [, , command, target] = process.argv;
    if (!target) throw new Error('Usage: generate-db-types.mjs prepare|generate <output-file>');
    if (command === 'prepare') await prepareMetaImage(target);
    else if (command === 'generate') await generateTypes(target, process.env.PGPORT);
    else throw new Error('Expected prepare or generate');
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
