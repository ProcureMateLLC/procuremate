const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const test = require('node:test');

const routerRequire = createRequire(
  require.resolve('expo-router/package.json', {
    paths: [require('node:path').resolve(__dirname, '../../apps/mobile')],
  }),
);
const queryString = routerRequire('query-string');

test('Expo Router query parameters preserve Unicode, escapes, arrays and order', () => {
  const params = { room: 'Pantry A/B', search: 'caf\u00e9 & tea', tag: ['low', 'a+b'] };
  const encoded = queryString.stringify(params, { sort: false });
  assert.equal(encoded, 'room=Pantry%20A%2FB&search=caf%C3%A9%20%26%20tea&tag=low&tag=a%2Bb');
  assert.deepEqual({ ...queryString.parse(encoded) }, params);
});

test('malformed escapes stay literal while valid Unicode decodes', () => {
  assert.deepEqual(
    { ...queryString.parse('name=%E2%82%AC&bad=%E0%A4%A&literal=%25') },
    {
      name: '\u20ac',
      bad: '%E0%A4%A',
      literal: '%',
    },
  );
});

test('long malformed route parameters avoid recursive decoding', () => {
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `
    const queryString = require(process.argv[1]);
    const malformed = '%FF'.repeat(20000);
    require('node:assert/strict').equal(queryString.parse('value=' + malformed).value, malformed);
  `,
      routerRequire.resolve('query-string'),
    ],
    { timeout: 5000, encoding: 'utf8' },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
