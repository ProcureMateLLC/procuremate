const { spawnSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

function isTransientTicketFailure(result) {
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  return (
    result.status === 68 &&
    !result.error &&
    /Error Domain=NSURLErrorDomain Code=-(?:1001|1005)\b/.test(output) &&
    output.includes('https://api.apple-cloudkit.com/')
  );
}

async function runStapler(
  action,
  appPath,
  {
    run = spawnSync,
    sleep: wait = sleep,
    report = (message) => process.stderr.write(message),
    initialFailure,
  } = {},
) {
  if (!['staple', 'validate'].includes(action)) throw new Error('Unsupported stapler action');
  for (let attempt = 1; ; attempt++) {
    const result =
      attempt === 1 && initialFailure
        ? initialFailure
        : run('xcrun', ['stapler', action, appPath], {
            encoding: 'utf8',
            timeout: 60_000,
            killSignal: 'SIGKILL',
          });
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    report(output);
    if (result.error) report(`${result.error.message}\n`);

    // Exit 68 also covers invalid tickets. Retry only the observed Apple
    // connection failure (or timeout), never a trust or signature failure.
    if (!isTransientTicketFailure(result) || attempt === 4) return result.status ?? 1;

    report(`Apple ticket lookup interrupted; retrying ${action} in ${attempt * 10} seconds.\n`);
    await wait(attempt * 10_000);
  }
}

module.exports = { runStapler, isTransientTicketFailure };

if (require.main === module) {
  if (process.argv.length !== 4 || !['staple', 'validate'].includes(process.argv[2])) {
    process.stderr.write('Usage: node macos-ticket.cjs <staple|validate> <app-path>\n');
    process.exitCode = 64;
  } else {
    runStapler(process.argv[2], process.argv[3]).then(
      (status) => {
        process.exitCode = status;
      },
      (error) => {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
      },
    );
  }
}
