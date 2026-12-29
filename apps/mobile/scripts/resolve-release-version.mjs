const [version] = process.argv.slice(2);

if (!version) {
  process.stderr.write('Usage: resolve-release-version.mjs <version>\n');
  process.exitCode = 1;
} else {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    process.stderr.write(
      'Mobile release version must contain three dot-separated integers (for example 1.2.3).\n',
    );
    process.exitCode = 1;
  } else {
    process.stdout.write(version);
  }
}
