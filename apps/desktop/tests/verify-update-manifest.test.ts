import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface ManifestFile {
  url: string;
  sha512: string;
  size: number;
}
interface UpdateManifest {
  version: string;
  path: string;
  sha512: string;
  files: ManifestFile[];
}

const requireScript = createRequire(__filename);
const { parseUpdateManifest, verifyUpdateManifest } = requireScript(
  '../scripts/verify-update-manifest.cjs',
) as {
  parseUpdateManifest: (text: string) => UpdateManifest;
  verifyUpdateManifest: (input: {
    text: string;
    directory: string;
    version: string;
  }) => UpdateManifest;
};
const script = path.resolve(__dirname, '../scripts/verify-update-manifest.cjs');
const version = '9.8.7';
let directory: string;
let installer: ManifestFile;

function artifact(url: string, bytes = Buffer.from(`Generated fixture bytes for ${url}`)) {
  writeFileSync(path.join(directory, url), bytes);
  return { url, sha512: createHash('sha512').update(bytes).digest('base64'), size: bytes.length };
}

// Same field order as the published Windows and macOS manifests. All bytes,
// hashes, sizes and versions are generated locally; no release artifact is copied.
function manifest(files: ManifestFile[] = [installer], primary = files[0]) {
  if (!primary) throw new Error('A fixture needs a primary file');
  return [
    `version: ${version}`,
    'files:',
    ...files.flatMap((file) => [
      `  - url: ${file.url}`,
      `    sha512: ${file.sha512}`,
      `    size: ${file.size}`,
    ]),
    `path: ${primary.url}`,
    `sha512: ${primary.sha512}`,
    "releaseDate: '2000-01-01T00:00:00.000Z'",
    '',
  ].join('\n');
}

function verify(text = manifest()) {
  return verifyUpdateManifest({ text, version, directory });
}

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'pm-update-manifest-'));
  installer = artifact('ProcureMate-win-x64.exe');
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('update manifest subset parser', () => {
  it('returns only the required fields from the published Windows shape', () => {
    expect(parseUpdateManifest(manifest())).toEqual({
      version,
      files: [installer],
      path: installer.url,
      sha512: installer.sha512,
    });
  });

  it('accepts quoted scalars, comments, CRLF, and a UTF-8 BOM', () => {
    const text = manifest()
      .replace(`version: ${version}`, `version: "${version}" # release version`)
      .replace(`url: ${installer.url}`, `url: '${installer.url}'`)
      .replace(`path: ${installer.url}`, `path: "${installer.url}"`)
      .replaceAll(`sha512: ${installer.sha512}`, `sha512: '${installer.sha512}'`)
      .replace(`size: ${installer.size}`, `size: "${installer.size}"`)
      .replaceAll('\n', '\r\n');
    expect(verify(`\uFEFF${text}`).files).toEqual([installer]);
  });

  it('ignores unknown fields and their nested mapping, list, and block-scalar continuations', () => {
    const text = [
      'releaseNotes: |',
      '  version: invalid nested version',
      '  files:',
      '    - url: ../notes-are-not-a-file',
      '      sha512: invalid',
      '  path: nested-path',
      'releaseName: A new release',
      'stagingPercentage: 25',
      'unknown:',
      '  another:',
      '    files: bogus',
      `version: ${version}`,
      'files:',
      '  - metadata:',
      '      url: ../not-a-real-file',
      '      nested:',
      '        size: invalid',
      `    url: ${installer.url}`,
      '    blockMapSize: 123',
      '    isAdminRightsRequired: false',
      '    releaseNotes: >-',
      '      sha512: not-a-required-hash',
      '      - url: ../not-a-real-entry',
      `    sha512: ${installer.sha512}`,
      '    extra:',
      '      - url: also-not-an-entry',
      `    size: ${installer.size}`,
      'extraRoot:',
      '  path: another-nested-path',
      `path: ${installer.url}`,
      `sha512: ${installer.sha512}`,
    ].join('\n');
    expect(verify(text).files).toEqual([installer]);
  });

  it('supports YAML single-quote escaping in a quoted file name', () => {
    const file = artifact("ProcureMate's-installer.exe");
    const text = manifest([file]).replaceAll(file.url, `'${file.url.replaceAll("'", "''")}'`);
    expect(verify(text).path).toBe(file.url);
  });

  it.each(['version', 'files', 'path', 'sha512'])(
    'requires the top-level %s field even when a nested field has that name',
    (field) => {
      const text =
        field === 'files'
          ? manifest().replace(/^files:\n(?:[ \t].*\n)*/m, '')
          : manifest().replace(new RegExp(`^${field}:.*\\n`, 'm'), '');
      expect(() => parseUpdateManifest(`unknown:\n  ${field}: nested\n${text}`)).toThrow(
        new RegExp(field, 'i'),
      );
    },
  );

  it.each(['url', 'sha512', 'size'])('requires every file entry to have %s', (field) => {
    const text = manifest().replace(new RegExp(`^    ${field}:.*\\n`, 'm'), '');
    const withoutUrl =
      field === 'url' ? text.replace(/^ {2}- url:.*$/m, '  - blockMapSize: 1') : text;
    expect(() => parseUpdateManifest(withoutUrl)).toThrow(new RegExp(field, 'i'));
  });

  it.each([
    ['version: 9.8.7', 'version:'],
    ['version: 9.8.7', 'version: not-a-version'],
    ['version: 9.8.7', 'version: "9.8.7'],
    ['files:', 'files: {}'],
    ['files:', 'files: []'],
  ])('rejects a malformed required field: %s → %s', (from, to) => {
    expect(() => parseUpdateManifest(manifest().replace(from, to))).toThrow();
  });

  it.each(['-1', '1.5', 'NaN', 'Infinity', '9007199254740992', '{}', ''])(
    'rejects malformed file size %j',
    (size) => {
      expect(() =>
        parseUpdateManifest(manifest().replace(`size: ${installer.size}`, `size: ${size}`)),
      ).toThrow(/size/i);
    },
  );

  it.each(['', 'not-base64', 'a'.repeat(88), Buffer.alloc(32).toString('base64')])(
    'rejects malformed SHA-512 %j',
    (sha512) => {
      expect(() =>
        parseUpdateManifest(
          manifest().replace(`    sha512: ${installer.sha512}`, `    sha512: ${sha512}`),
        ),
      ).toThrow(/sha512|SHA-512/i);
    },
  );

  it.each(['', 'null', '{}', '[]', '|', '# missing'])('rejects malformed file URL %j', (url) => {
    expect(() =>
      parseUpdateManifest(manifest().replace(`url: ${installer.url}`, `url: ${url}`)),
    ).toThrow(/url/i);
  });

  it.each([
    `version: ${version}\n`,
    `path: ProcureMate-win-x64.exe\n`,
    `sha512: ${createHash('sha512').update('duplicate').digest('base64')}\n`,
    'files:\n',
  ])('rejects ambiguous duplicate required root fields', (extra) => {
    expect(() => parseUpdateManifest(extra + manifest())).toThrow(/duplicate/i);
  });

  it('rejects duplicate required file fields and continuations of a required scalar', () => {
    expect(() =>
      parseUpdateManifest(
        manifest().replace(
          `    size: ${installer.size}`,
          `    size: ${installer.size}\n    size: ${installer.size}`,
        ),
      ),
    ).toThrow(/duplicate/i);
    expect(() =>
      parseUpdateManifest(
        manifest().replace(`version: ${version}`, `version: ${version}\n  continued`),
      ),
    ).toThrow(/version/i);
    expect(() =>
      parseUpdateManifest(
        manifest().replace(
          `    size: ${installer.size}`,
          `    size: ${installer.size}\n      continued`,
        ),
      ),
    ).toThrow(/size/i);
  });
});

describe('update manifest artifact verification', () => {
  it('verifies generated Windows installer bytes', () => {
    expect(verify().files).toEqual([installer]);
  });

  it.each(['x64', 'arm64'])(
    'verifies the published %s Mac shape and every listed artifact',
    (arch) => {
      const zip = artifact(`ProcureMate-mac-${arch}.zip`);
      const dmg = artifact(`ProcureMate-mac-${arch}.dmg`);
      expect(verify(manifest([zip, dmg])).files).toEqual([zip, dmg]);
      expect(verify(manifest([dmg, zip], zip)).path).toBe(zip.url);
      writeFileSync(path.join(directory, dmg.url), 'wrong dmg bytes');
      expect(() => verify(manifest([zip, dmg]))).toThrow(/size|SHA-512/);
    },
  );

  it('checks the expected version', () => {
    expect(() => verifyUpdateManifest({ text: manifest(), directory, version: '9.8.8' })).toThrow(
      /version 9\.8\.7.*9\.8\.8/,
    );
  });

  it('checks SHA-512 even when the artifact has the expected size', () => {
    writeFileSync(path.join(directory, installer.url), Buffer.alloc(installer.size, 1));
    expect(() => verify()).toThrow(/different SHA-512/);
  });

  it('checks the byte size independently of the matching hash', () => {
    expect(() => verify(manifest([{ ...installer, size: installer.size + 1 }]))).toThrow(/size/i);
  });

  it('rejects a missing file and a directory with the expected name', () => {
    rmSync(path.join(directory, installer.url));
    expect(() => verify()).toThrow(/missing|does not exist/i);
    mkdirSync(path.join(directory, installer.url));
    expect(() => verify()).toThrow(/regular file|not a file/i);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a file link outside the artifact directory',
    () => {
      const staged = path.join(directory, 'staged');
      mkdirSync(staged);
      symlinkSync(path.join(directory, installer.url), path.join(staged, installer.url));
      expect(() => verifyUpdateManifest({ text: manifest(), version, directory: staged })).toThrow(
        /regular file|outside|link/i,
      );
    },
  );

  it.each([
    '../escape.exe',
    'sub/file.exe',
    'sub\\file.exe',
    '..',
    'file..exe',
    '/root.exe',
    'C:escape.exe',
    'file.exe:stream',
    '.',
    'bad\u0000name.exe',
  ])('rejects unsafe artifact URL %j before reading a file', (url) => {
    expect(() => verify(manifest([{ ...installer, url }]))).toThrow(/bare file name/);
  });

  it('requires the top-level path to reference an entry and its hash', () => {
    expect(() => verify(manifest().replace(`path: ${installer.url}`, 'path: absent.exe'))).toThrow(
      /path.*files/i,
    );
    expect(() =>
      verify(
        manifest().replace(
          `\nsha512: ${installer.sha512}`,
          `\nsha512: ${createHash('sha512').update('other').digest('base64')}`,
        ),
      ),
    ).toThrow(/top-level.*SHA-512|sha512.*path/i);
  });

  it('accepts an empty artifact when its zero size and hash match', () => {
    expect(verify(manifest([artifact('empty.zip', Buffer.alloc(0))])).files[0]?.size).toBe(0);
  });
});

describe('update manifest CLI', () => {
  it('runs without npm dependencies and reports a named manifest failure without a stack', () => {
    const manifestPath = path.join(directory, 'latest.yml');
    writeFileSync(manifestPath, manifest());
    const passed = spawnSync(process.execPath, [script, manifestPath, directory, version], {
      encoding: 'utf8',
    });
    expect(passed.status).toBe(0);
    const failed = spawnSync(process.execPath, [script, manifestPath, directory, '9.8.8'], {
      encoding: 'utf8',
    });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('latest.yml');
    expect(failed.stderr).toMatch(/version 9\.8\.7.*9\.8\.8/);
    expect(failed.stderr).not.toMatch(/\n\s+at /);
  });

  it('returns exit 1 and a usage sentence for missing arguments', () => {
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Usage:.*manifest.*directory.*version/);
  });

  it('reports an unreadable manifest with a plain sentence', () => {
    const result = spawnSync(
      process.execPath,
      [script, path.join(directory, 'missing.yml'), directory, version],
      { encoding: 'utf8' },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('missing.yml: The update manifest could not be read.\n');
  });
});
