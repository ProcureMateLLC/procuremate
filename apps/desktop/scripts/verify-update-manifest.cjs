// The publish job has no npm install. Read only electron-builder's update
// fields; unknown metadata and its indented continuations are deliberately ignored.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const ROOT_FIELDS = new Set(['version', 'path', 'sha512']);
const FILE_FIELDS = new Set(['url', 'sha512', 'size']);
const VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function malformed(field) {
  return new Error(`The update manifest has a malformed ${field} field.`);
}

function scalar(raw, field) {
  const text = raw.trim();
  let value;
  if (text.startsWith("'")) {
    const quoted = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(text);
    if (!quoted) throw malformed(field);
    value = quoted[1].replaceAll("''", "'");
  } else if (text.startsWith('"')) {
    const quoted = /^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/.exec(text);
    if (!quoted) throw malformed(field);
    try {
      value = JSON.parse(quoted[1]);
    } catch {
      throw malformed(field);
    }
  } else {
    value = text.replace(/(?:^|\s+)#.*$/, '').trim();
    // Required values are scalars, never YAML collections, aliases or blocks.
    if (/^[\[\]{}|>!&*]/.test(value) || /^(?:null|~|true|false)$/i.test(value)) {
      throw malformed(field);
    }
  }
  if (!value) throw malformed(field);
  return value;
}

function assign(target, key, raw, label) {
  if (Object.hasOwn(target, key)) {
    throw new Error(`The update manifest has a duplicate ${label} field.`);
  }
  const value = scalar(raw, label);
  if (key === 'size') {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw malformed(label);
    target[key] = Number(value);
  } else {
    if (key === 'version' && !VERSION.test(value)) throw malformed(label);
    if (
      key === 'sha512' &&
      (Buffer.from(value, 'base64').length !== 64 ||
        Buffer.from(value, 'base64').toString('base64') !== value)
    ) {
      throw malformed(label);
    }
    target[key] = value;
  }
}

function parseUpdateManifest(text) {
  if (typeof text !== 'string') throw malformed('manifest');
  const result = {};
  let section = 'ignored';
  let rootScalar;
  let item;
  let itemIndent;
  let continuation;

  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const body = line.trimStart();
    if (indent === 0) {
      continuation = undefined;
      const field = /^([\w-]+):\s*(.*)$/.exec(body);
      section = 'ignored';
      if (!field) continue;
      const [, key, raw] = field;
      if (key === 'files') {
        if (Object.hasOwn(result, 'files')) {
          throw new Error('The update manifest has a duplicate files field.');
        }
        if (raw.replace(/#.*$/, '').trim()) throw malformed('files');
        result.files = [];
        section = 'files';
        item = itemIndent = undefined;
      } else if (ROOT_FIELDS.has(key)) {
        assign(result, key, raw, key);
        rootScalar = key;
        section = 'scalar';
      }
      continue;
    }
    if (section === 'ignored') continue;
    if (section === 'scalar') throw malformed(rootScalar);

    // An ignored file property can contain a block scalar, mapping or list.
    // None of those nested lines may create a new file or supply its fields.
    if (continuation && indent > continuation.indent) {
      if (continuation.required) throw malformed(continuation.key);
      continue;
    }
    continuation = undefined;
    let property = body;
    if (/^-(?:\s|$)/.test(body) && (itemIndent === undefined || indent === itemIndent)) {
      itemIndent = indent;
      item = {};
      result.files.push(item);
      property = body.slice(1).trimStart();
    } else if (!item || indent !== itemIndent + 2) {
      throw malformed('files');
    }
    const field = /^([\w-]+):\s*(.*)$/.exec(property);
    if (!field) {
      if (property) throw malformed('files');
      continue;
    }
    const [, key, raw] = field;
    const required = FILE_FIELDS.has(key);
    if (required) assign(item, key, raw, `files ${key}`);
    continuation = { indent: itemIndent + 2, required, key: `files ${key}` };
  }

  for (const key of ROOT_FIELDS) {
    if (!Object.hasOwn(result, key)) {
      throw new Error(`The update manifest is missing required ${key}.`);
    }
  }
  if (!result.files?.length)
    throw new Error('The update manifest must have a non-empty files list.');
  for (const file of result.files) {
    for (const key of FILE_FIELDS) {
      if (!Object.hasOwn(file, key)) {
        throw new Error(`The update manifest is missing required files ${key}.`);
      }
    }
  }
  return result;
}

function requireFileName(name) {
  // Check Windows drive/alternate-stream syntax even when this runs on a Mac.
  if (name === '.' || name.includes('..') || /[\\/:\x00-\x1f\x7f]/.test(name)) {
    throw new Error(`The update manifest must use a bare file name for each artifact.`);
  }
}

function fileDigest(filePath) {
  const hash = createHash('sha512');
  const buffer = Buffer.alloc(64 * 1024);
  const descriptor = fs.openSync(filePath, 'r');
  try {
    let count;
    while ((count = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest('base64');
  } finally {
    fs.closeSync(descriptor);
  }
}

function verifyUpdateManifest({ text, version, directory }) {
  const manifest = parseUpdateManifest(text);
  if (manifest.version !== version) {
    throw new Error(
      `The update manifest says version ${manifest.version} but this release is ${version}.`,
    );
  }
  requireFileName(manifest.path);
  for (const file of manifest.files) requireFileName(file.url);
  const primary = manifest.files.find((file) => file.url === manifest.path);
  if (!primary) throw new Error('The update manifest path does not name any files entry.');
  if (manifest.sha512 !== primary.sha512) {
    throw new Error('The update manifest top-level SHA-512 differs from the entry named by path.');
  }
  for (const file of manifest.files) {
    const filePath = path.join(directory, file.url);
    let stat;
    try {
      stat = fs.lstatSync(filePath);
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new Error(`The update manifest lists ${file.url}, but that file is missing.`);
      }
      throw new Error(`The update manifest cannot read ${file.url}.`);
    }
    if (!stat.isFile()) {
      throw new Error(`The update manifest lists ${file.url}, which is not a regular file.`);
    }
    if (stat.size !== file.size) {
      throw new Error(`The update manifest lists ${file.url} with a different size than the file.`);
    }
    if (fileDigest(filePath) !== file.sha512) {
      throw new Error(
        `The update manifest lists ${file.url} with a different SHA-512 than the file.`,
      );
    }
  }
  return manifest;
}

module.exports = { parseUpdateManifest, verifyUpdateManifest };

if (require.main === module) {
  if (process.argv.length !== 5) {
    process.stderr.write(
      'Usage: node verify-update-manifest.cjs <manifest> <directory> <version>\n',
    );
    process.exitCode = 1;
  } else {
    const [manifestPath, directory, version] = process.argv.slice(2);
    try {
      let text;
      try {
        text = fs.readFileSync(manifestPath, 'utf8');
      } catch {
        throw new Error('The update manifest could not be read.');
      }
      verifyUpdateManifest({ text, directory, version });
      process.stdout.write(
        `${path.basename(manifestPath)} matches version ${version} and its artifact bytes.\n`,
      );
    } catch (error) {
      process.stderr.write(`${path.basename(manifestPath)}: ${error.message}\n`);
      process.exitCode = 1;
    }
  }
}
