import { pathToFileURL } from 'node:url';

const apiOrigin = 'https://api.github.com';
const workflow = 'mobile-release.yml';
const manualReleaseTitle = 'Manual mobile store release';
const publicationJobs = {
  ios: 'Publish iOS to TestFlight',
  android: 'Publish Android to Play Internal',
};
const iosUploadJob = 'Upload iOS archive to TestFlight';

async function readJson(path, token, request) {
  let response;
  try {
    response = await request(`${apiOrigin}${path}`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
  } catch {
    throw new Error('Mobile release order check failed or timed out.');
  }
  if (!response.ok) {
    throw new Error(`Mobile release order check returned HTTP ${response.status}.`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error('Mobile release order check returned invalid JSON.');
  }
}

function addCoverage(jobs, superseding, runNumber, includeIosUpload = false) {
  for (const [platform, jobName] of Object.entries(publicationJobs)) {
    if (
      superseding[platform] === null &&
      jobs.some((job) => job.name === jobName && job.conclusion === 'success')
    ) {
      superseding[platform] = runNumber;
    }
  }
  if (
    includeIosUpload &&
    superseding.iosUpload === null &&
    jobs.some((job) => job.name === iosUploadJob && job.conclusion === 'success')
  ) {
    superseding.iosUpload = runNumber;
  }
}

export async function findSupersedingRelease(
  { repository, runNumber, runId, runAttempt, token },
  request = fetch,
) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) {
    throw new Error('Mobile release order check requires a repository.');
  }
  if (
    !Number.isSafeInteger(runNumber) ||
    runNumber < 1 ||
    !Number.isSafeInteger(runId) ||
    runId < 1 ||
    !Number.isSafeInteger(runAttempt) ||
    runAttempt < 1 ||
    !token
  ) {
    throw new Error('Mobile release order check requires run identity and token.');
  }
  const superseding = { ios: null, android: null, iosUpload: null };
  if (runAttempt > 1) {
    const currentJobs = await readJson(
      `/repos/${repository}/actions/runs/${runId}/jobs?filter=all&per_page=100`,
      token,
      request,
    );
    if (!Array.isArray(currentJobs.jobs)) {
      throw new Error('Mobile release order check returned invalid jobs.');
    }
    addCoverage(currentJobs.jobs, superseding, runNumber, true);
  }
  const runs = await readJson(
    `/repos/${repository}/actions/workflows/${workflow}/runs?per_page=100`,
    token,
    request,
  );
  if (!Array.isArray(runs.workflow_runs)) {
    throw new Error('Mobile release order check returned invalid workflow runs.');
  }
  const candidates = runs.workflow_runs
    .filter(
      (run) =>
        Number.isSafeInteger(run.run_number) &&
        run.run_number > runNumber &&
        Number.isSafeInteger(run.id) &&
        run.status === 'completed' &&
        (run.event === 'push' || run.display_title === manualReleaseTitle),
    )
    .sort((left, right) => right.run_number - left.run_number);

  for (const candidate of candidates) {
    const jobs = await readJson(
      `/repos/${repository}/actions/runs/${candidate.id}/jobs?filter=all&per_page=100`,
      token,
      request,
    );
    if (!Array.isArray(jobs.jobs)) {
      throw new Error('Mobile release order check returned invalid jobs.');
    }
    addCoverage(jobs.jobs, superseding, candidate.run_number);
    if (superseding.ios !== null && superseding.android !== null) break;
  }
  return superseding;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const superseding = await findSupersedingRelease({
      repository: process.env.GITHUB_REPOSITORY,
      runNumber: Number(process.env.GITHUB_RUN_NUMBER),
      runId: Number(process.env.GITHUB_RUN_ID),
      runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
      token: process.env.GITHUB_TOKEN,
    });
    process.stdout.write(JSON.stringify(superseding));
  } catch (error) {
    const message =
      error instanceof Error && error.message.startsWith('Mobile release order check')
        ? error.message
        : 'Mobile release order check failed.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
