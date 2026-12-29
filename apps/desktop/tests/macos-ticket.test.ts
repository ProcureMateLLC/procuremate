import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

interface ValidationResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

const requireScript = createRequire(__filename);
const { runStapler } = requireScript('../scripts/macos-ticket.cjs') as {
  runStapler: (
    action: string,
    appPath: string,
    dependencies: {
      run: (...args: unknown[]) => ValidationResult;
      sleep: (milliseconds: number) => Promise<void>;
      report: (message: string) => void;
      initialFailure?: ValidationResult;
    },
  ) => Promise<number>;
};

const success: ValidationResult = {
  status: 0,
  stdout: 'The validate action worked!\n',
  stderr: '',
};
const connectionLost: ValidationResult = {
  status: 68,
  stdout: 'The validate action failed! Error 68.\n',
  stderr:
    'error is Error Domain=NSURLErrorDomain Code=-1005 "The network connection was lost." ' +
    'NSErrorFailingURLStringKey=https://api.apple-cloudkit.com/database/1/com.apple.gk.ticket-delivery/production/public/records/lookup\n',
};

function dependencies(...results: ValidationResult[]) {
  const run = vi.fn<(...args: unknown[]) => ValidationResult>();
  for (const result of results) run.mockReturnValueOnce(result);
  return {
    run,
    sleep: vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(),
    report: vi.fn(),
  };
}

describe('macOS ticket validation', () => {
  it('recovers from the observed Apple connection loss without rebuilding or bypassing validation', async () => {
    const deps = dependencies(connectionLost, success);
    const appPath = '/Volumes/ProcureMate Installer/ProcureMate.app';
    await expect(runStapler('validate', appPath, deps)).resolves.toBe(0);
    expect(deps.run.mock.calls).toEqual([
      [
        'xcrun',
        ['stapler', 'validate', appPath],
        { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' },
      ],
      [
        'xcrun',
        ['stapler', 'validate', appPath],
        { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' },
      ],
    ]);
    expect(deps.sleep.mock.calls).toEqual([[10_000]]);
    expect(deps.report.mock.calls.flat().join('')).toContain(connectionLost.stderr);
  });

  it('bounds repeated network failures and preserves the failing exit code', async () => {
    const deps = dependencies(connectionLost, connectionLost, connectionLost, connectionLost);
    await expect(runStapler('validate', '/app', deps)).resolves.toBe(68);
    expect(deps.run).toHaveBeenCalledTimes(4);
    expect(deps.sleep.mock.calls).toEqual([[10_000], [20_000], [30_000]]);
  });

  it('also retries a timed-out Apple ticket lookup', async () => {
    const deps = dependencies(
      { ...connectionLost, stderr: connectionLost.stderr.replace('-1005', '-1001') },
      success,
    );
    await expect(runStapler('validate', '/app', deps)).resolves.toBe(0);
    expect(deps.run).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ...connectionLost, stderr: 'The ticket is invalid.' },
    { ...connectionLost, stderr: connectionLost.stderr.replace('-1005', '-1200') },
    {
      ...connectionLost,
      stderr: connectionLost.stderr.replace('api.apple-cloudkit.com', 'unrelated.invalid'),
    },
    { ...connectionLost, status: 65 },
    { status: 66, stdout: 'No ticket found.', stderr: '' },
    { status: null, stdout: '', stderr: '', error: new Error('spawnSync xcrun ENOENT') },
    { status: null, stdout: '', stderr: '', error: new Error('spawnSync xcrun ETIMEDOUT') },
  ])('fails immediately for non-transient validation errors: %j', async (result) => {
    const deps = dependencies(result);
    await expect(runStapler('validate', '/app', deps)).resolves.toBe(result.status ?? 1);
    expect(deps.run).toHaveBeenCalledTimes(1);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it('does not retry a healthy validation', async () => {
    const deps = dependencies(success);
    await expect(runStapler('validate', '/app', deps)).resolves.toBe(0);
    expect(deps.run).toHaveBeenCalledTimes(1);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it('counts the notarization client failure in the same bounded retry budget', async () => {
    const deps = dependencies(connectionLost, connectionLost, success);
    await expect(
      runStapler('staple', '/signed app', { ...deps, initialFailure: connectionLost }),
    ).resolves.toBe(0);
    expect(deps.run).toHaveBeenCalledTimes(3);
    expect(
      deps.run.mock.calls.every(
        (call) => JSON.stringify(call[1]) === JSON.stringify(['stapler', 'staple', '/signed app']),
      ),
    ).toBe(true);
    expect(deps.sleep.mock.calls).toEqual([[10_000], [20_000], [30_000]]);
  });
});
