const stableTag = /^desktop-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function parseTag(tag) {
  const match = stableTag.exec(tag);
  if (!match) throw new Error(`Desktop release tag is not stable semantic version: ${tag}`);
  return match.slice(1).map(BigInt);
}

function selectLatestFlag(candidateTag, latestTag) {
  const candidate = parseTag(candidateTag);
  if (!latestTag) return '--latest';
  const latest = parseTag(latestTag);
  for (let index = 0; index < candidate.length; index += 1) {
    if (candidate[index] > latest[index]) return '--latest';
    if (candidate[index] < latest[index]) return '--latest=false';
  }
  return '--latest=false';
}

module.exports = { selectLatestFlag };

if (require.main === module) {
  try {
    process.stdout.write(selectLatestFlag(process.argv[2] ?? '', process.argv[3] ?? ''));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'Desktop release order failed'}\n`,
    );
    process.exitCode = 1;
  }
}
