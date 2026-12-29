const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const mobileRequire = createRequire(path.join(root, 'apps/mobile/package.json'));
const webRequire = createRequire(path.join(root, 'apps/web/package.json'));
const expoRequire = createRequire(mobileRequire.resolve('expo/package.json'));
const cliRequire = createRequire(expoRequire.resolve('@expo/cli/package.json'));
const { PluginSchema, DevToolsPluginOutputSchema } = cliRequire(
  './build/src/start/server/DevToolsPlugin.schema.js',
);
const { createMCPDevToolsExtensionSchema } = cliRequire(
  './build/src/start/server/createMCPDevToolsExtensionSchema.js',
);

const plugin = {
  packageName: 'fixture-devtools',
  packageRoot: '/fixture',
  cliExtensions: {
    description: 'Fixture commands',
    entryPoint: './commands.js',
    commands: [
      {
        name: 'inspect',
        title: 'Inspect the fixture',
        environments: ['cli', 'mcp'],
        parameters: [
          { name: 'label', type: 'text' },
          { name: 'count', type: 'number' },
          { name: 'confirmed', type: 'confirm' },
        ],
      },
    ],
  },
};

test('Expo CLI validates plugin descriptors and output with the patched Zod', () => {
  const parsed = PluginSchema.parse(plugin);
  assert.deepEqual(parsed, plugin);
  assert.ok(Object.isFrozen(parsed.cliExtensions.commands[0].environments));
  const invalid = PluginSchema.safeParse({ ...plugin, packageName: '' });
  assert.equal(invalid.success, false);
  assert.ok(invalid.error.issues.some((issue) => issue.path[0] === 'packageName'));

  const output = [
    { type: 'text', text: 'Ready', level: 'info' },
    { type: 'image', url: 'https://example.com/fixture.png' },
    { type: 'audio', url: 'https://example.com/fixture.wav' },
  ];
  assert.deepEqual(DevToolsPluginOutputSchema.parse(output), output);
  assert.equal(
    DevToolsPluginOutputSchema.safeParse([{ type: 'image', url: 'invalid' }]).success,
    false,
  );
});

test('Expo CLI command schemas retain typed parameters and reject unknown commands or fields', () => {
  const schema = createMCPDevToolsExtensionSchema(plugin);
  const command = { command: 'inspect', label: 'Pantry', count: 2, confirmed: true };
  assert.deepEqual(schema.parse(command), command);
  assert.deepEqual(schema.parse({ command: 'inspect' }), { command: 'inspect' });
  for (const invalid of [
    { command: 'unknown' },
    { ...command, count: '2' },
    { ...command, confirmed: 'yes' },
    { ...command, unexpected: true },
  ]) {
    assert.equal(schema.safeParse(invalid).success, false);
  }
});

for (const [name, load] of [
  ['web', webRequire],
  ['mobile', mobileRequire],
  ['Expo CLI', cliRequire],
]) {
  test(`${name} rejects an oversized bounded collection before parsing its elements`, () => {
    const { z } = load('zod');
    let visited = 0;
    const element = z.preprocess((value) => {
      visited += 1;
      return value;
    }, z.string());
    const result = z.array(element).max(2).safeParse(Array(100).fill(null));
    assert.equal(result.success, false);
    assert.equal(visited, 0);
    assert.equal(result.error.issues.length, 1);
  });
}
