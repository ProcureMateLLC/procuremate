import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('simulator entitlement verifier rejects missing/wrong identities in every architecture', () => {
  const script = fileURLToPath(new URL('../verify-ios-simulator-entitlements.py', import.meta.url));
  const program = `
import importlib.util, plistlib, struct, sys
spec = importlib.util.spec_from_file_location('verify_simulator', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
expected = '6H8VWW4K3H.com.procuremate.app'
def binary(identity=expected, section_name=b'__entitlements'):
    payload = plistlib.dumps({'application-identifier': identity})
    header = struct.pack('<IIIIIIII', 0xfeedfacf, 0x100000c, 0, 2, 1, 152, 0, 0)
    segment = struct.pack('<II16sQQQQIIII', 0x19, 152, b'__TEXT', 0, 0, 0, 0, 0, 0, 1, 0)
    section = struct.pack('<16s16sQQIIIIIIII', section_name, b'__TEXT', 0, len(payload), 184, 0, 0, 0, 0, 0, 0, 0)
    return header + segment + section + payload
def universal(first, second):
    header = struct.pack('>II', 0xcafebabe, 2)
    header += struct.pack('>IIIII', 0x100000c, 0, 48, len(first), 0)
    header += struct.pack('>IIIII', 0x1000007, 0, 48 + len(first), len(second), 0)
    return header + first + second
module.verify(binary(), expected)
module.verify(universal(binary(), binary()), expected)
bad = [b'', binary('wrong.app'), binary(section_name=b'__other'), binary()[:100],
       universal(binary(), binary('wrong.app')), universal(binary('wrong.app'), binary())]
for value in bad:
    try:
        module.verify(value, expected)
    except (ValueError, struct.error):
        pass
    else:
        raise AssertionError('Invalid executable accepted')
print('2 valid and 6 invalid simulator executable fixtures verified')
`;
  const result = spawnSync(
    process.platform === 'win32' ? 'python' : 'python3',
    ['-c', program, script],
    {
      encoding: 'utf8',
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
