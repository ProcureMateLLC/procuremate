import assert from 'node:assert/strict';
import test from 'node:test';
import { generateTypes, META_IMAGE, prepareMetaImage } from './generate-db-types.mjs';

const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const fail = (stderr) => ({ status: 1, stdout: '', stderr });

function imageRunner({
  cached = false,
  corrupt = false,
  pulls = [ok()],
  mirror = fail('mirror unavailable'),
  tagged = ok(),
} = {}) {
  const calls = [];
  const waits = [];
  let available = false;
  let pullIndex = 0;
  return {
    calls,
    waits,
    options: {
      exists: () => cached,
      sleep: async (ms) => waits.push(ms),
      log: () => {},
      run: (command, args) => {
        calls.push([command, ...args]);
        if (args[0] === 'image') return available ? ok() : fail('No such image');
        if (args[0] === 'load') {
          available = !corrupt;
          return corrupt ? fail('invalid tar') : ok();
        }
        if (args[0] === 'pull') {
          if (args[1].startsWith('ghcr.io/')) return mirror;
          const result = pulls[Math.min(pullIndex++, pulls.length - 1)];
          available = result.status === 0;
          return result;
        }
        if (args[0] === 'tag') return tagged;
        assert.equal(args[0], 'save');
        return ok();
      },
    },
  };
}

test('a restored image avoids the throttled registry entirely', async () => {
  const fixture = imageRunner({ cached: true });
  await prepareMetaImage('/tmp/meta.tar', fixture.options);
  assert.ok(fixture.calls.some((c) => c[1] === 'load'));
  assert.ok(!fixture.calls.some((c) => c[1] === 'pull'));
  assert.deepEqual(fixture.waits, []);
});

test('a cache miss pulls the pinned image and saves it for later jobs', async () => {
  const fixture = imageRunner();
  await prepareMetaImage('/tmp/meta.tar', fixture.options);
  assert.ok(fixture.calls.some((c) => c.join(' ') === `docker pull ${META_IMAGE}`));
  assert.deepEqual(fixture.calls.at(-1), [
    'docker',
    'save',
    '--output',
    '/tmp/meta.tar',
    META_IMAGE,
  ]);
});

test('registry throttling retries with bounded increasing backoff', async () => {
  const fixture = imageRunner({
    pulls: [fail('toomanyrequests: Data limit exceeded'), fail('429 Too Many Requests'), ok()],
  });
  await prepareMetaImage('/tmp/meta.tar', fixture.options);
  assert.deepEqual(fixture.waits, [30000, 90000]);
});

test('an ECR throttle uses the official same-version mirror before waiting', async () => {
  const fixture = imageRunner({
    pulls: [fail('toomanyrequests: Data limit exceeded')],
    mirror: ok(),
  });
  await prepareMetaImage('/tmp/meta.tar', fixture.options);
  assert.deepEqual(fixture.waits, []);
  assert.ok(
    fixture.calls.some((c) => c.join(' ') === 'docker pull ghcr.io/supabase/postgres-meta:v0.96.6'),
  );
  assert.ok(
    fixture.calls.some(
      (c) => c.join(' ') === `docker tag ghcr.io/supabase/postgres-meta:v0.96.6 ${META_IMAGE}`,
    ),
  );
  assert.equal(fixture.calls.at(-1)[1], 'save');
});

test('a mirror tagging failure cannot publish a cache under the canonical image name', async () => {
  const fixture = imageRunner({
    pulls: [fail('toomanyrequests')],
    mirror: ok(),
    tagged: fail('tag failed'),
  });
  await assert.rejects(prepareMetaImage('/tmp/meta.tar', fixture.options), /tag failed/);
  assert.ok(!fixture.calls.some((c) => c[1] === 'save'));
});

test('persistent throttling fails after four pulls and never saves a missing image', async () => {
  const fixture = imageRunner({ pulls: [fail('toomanyrequests: Data limit exceeded')] });
  await assert.rejects(prepareMetaImage('/tmp/meta.tar', fixture.options), /registry/);
  assert.equal(fixture.calls.filter((c) => c[1] === 'pull' && c[2] === META_IMAGE).length, 4);
  assert.deepEqual(fixture.waits, [30000, 90000, 180000]);
  assert.ok(!fixture.calls.some((c) => c[1] === 'save'));
});

test('other registry errors retry once, then fail without publishing a cache', async () => {
  for (const error of ['unauthorized', 'manifest unknown', 'connection refused']) {
    const fixture = imageRunner({ pulls: [fail(error)] });
    await assert.rejects(prepareMetaImage('/tmp/meta.tar', fixture.options), /registry/);
    assert.deepEqual(fixture.waits, [30000]);
    assert.equal(fixture.calls.filter((c) => c[1] === 'pull').length, 2);
    assert.ok(!fixture.calls.some((c) => c[1] === 'save'));
  }
});

test('a corrupt cache can be replaced', async () => {
  const fixture = imageRunner({ cached: true, corrupt: true });
  await prepareMetaImage('/tmp/meta.tar', fixture.options);
  assert.equal(fixture.calls.filter((c) => c[1] === 'pull').length, 1);
  assert.equal(fixture.calls.at(-1)[1], 'save');
});

function generator(result) {
  const commands = [];
  const writes = [];
  const removals = [];
  const renames = [];
  return {
    commands,
    writes,
    removals,
    renames,
    options: {
      run: (command, args) => {
        commands.push([command, ...args]);
        return result;
      },
      write: async (...args) => writes.push(args),
      remove: async (...args) => removals.push(args),
      rename: async (...args) => renames.push(args),
    },
  };
}

test('successful generation atomically publishes canonical nonempty TypeScript', async () => {
  const fixture = generator(ok('export type Database = { public: {} }\n\n'));
  await generateTypes('/tmp/database.types.ts', '5433', fixture.options);
  assert.equal(fixture.commands.length, 1);
  assert.ok(fixture.commands[0].includes('supabase@2.109.1'));
  assert.ok(fixture.commands[0].some((a) => a.includes('127.0.0.1:5433')));
  assert.deepEqual(fixture.writes, [
    ['/tmp/database.types.ts.partial', 'export type Database = { public: {} }\n'],
  ]);
  assert.deepEqual(fixture.renames, [['/tmp/database.types.ts.partial', '/tmp/database.types.ts']]);
});

test('SQL errors and empty or invalid output never publish a stale artifact or retry', async () => {
  for (const result of [
    fail('schema error'),
    { ...fail('schema error'), stdout: 'export type Database = {}' },
    ok(''),
    ok('registry rate limited'),
  ]) {
    const fixture = generator(result);
    await assert.rejects(generateTypes('/tmp/database.types.ts', '5433', fixture.options));
    assert.equal(fixture.commands.length, 1);
    assert.equal(fixture.writes.length, 0);
    assert.equal(fixture.renames.length, 0);
    assert.ok(fixture.removals.some((c) => c[0] === '/tmp/database.types.ts'));
  }
});

test('invalid database ports are refused before invoking any command', async () => {
  for (const port of [undefined, '', '0', '65536', '5432/remote', '5432;echo']) {
    const fixture = generator(ok());
    await assert.rejects(generateTypes('/tmp/database.types.ts', port, fixture.options), /PGPORT/);
    assert.equal(fixture.commands.length, 0);
  }
});

test('a transient non-throttle registry error can recover on its one retry', async () => {
  const fixture = imageRunner({ pulls: [fail('connection reset by peer'), ok()] });
  await prepareMetaImage('/tmp/meta.tar', fixture.options);
  assert.deepEqual(fixture.waits, [30000]);
  assert.equal(fixture.calls.at(-1)[1], 'save');
});

test('a non-throttle error still gets one retry after a throttle', async () => {
  const fixture = imageRunner({ pulls: [fail('toomanyrequests'), fail('connection reset'), ok()] });
  await prepareMetaImage('/tmp/meta.tar', fixture.options);
  assert.deepEqual(fixture.waits, [30000, 30000]);
});
