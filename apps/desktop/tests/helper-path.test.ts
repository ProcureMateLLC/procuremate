import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveHelperLaunch } from '../src/helper-path';

describe('resolveHelperLaunch', () => {
  it('uses the bundled Windows helper in production', () => {
    expect(
      resolveHelperLaunch({
        isPackaged: true,
        platform: 'win32',
        resourcesPath: 'C:\\ProcureMate\\resources',
        compiledDirectory: 'C:\\repo\\apps\\desktop\\dist',
      }),
    ).toEqual({
      command: path.join(
        'C:\\ProcureMate\\resources',
        'camera-helper',
        'ProcureMateCameraHelper.exe',
      ),
      args: ['--desktop-managed'],
    });
  });

  it('runs the source package with Python 3.12 during Windows development', () => {
    const result = resolveHelperLaunch({
      isPackaged: false,
      platform: 'win32',
      resourcesPath: 'unused',
      compiledDirectory: 'C:\\repo\\apps\\desktop\\dist',
    });
    expect(result.command).toBe('py');
    expect(result.args).toEqual(['-3.12', '-m', 'procuremate_agent.main', '--desktop-managed']);
    expect(result.cwd).toBe(path.resolve('C:\\repo\\apps\\desktop\\dist', '../../../agent'));
  });
});
