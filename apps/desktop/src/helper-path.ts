import path from 'node:path';

export interface HelperLaunchSpec {
  command: string;
  args: string[];
  cwd?: string;
}

interface ResolveHelperLaunchInput {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  resourcesPath: string;
  compiledDirectory: string;
  explicitPath?: string;
}

export function resolveHelperLaunch(input: ResolveHelperLaunchInput): HelperLaunchSpec {
  if (input.explicitPath) {
    return { command: path.resolve(input.explicitPath), args: ['--desktop-managed'] };
  }

  if (input.isPackaged) {
    const executable =
      input.platform === 'win32' ? 'ProcureMateCameraHelper.exe' : 'ProcureMateCameraHelper';
    return {
      command: path.join(input.resourcesPath, 'camera-helper', executable),
      args: ['--desktop-managed'],
    };
  }

  const agentDirectory = path.resolve(input.compiledDirectory, '../../../agent');
  return {
    command: input.platform === 'win32' ? 'py' : 'python3',
    args:
      input.platform === 'win32'
        ? ['-3.12', '-m', 'procuremate_agent.main', '--desktop-managed']
        : ['-m', 'procuremate_agent.main', '--desktop-managed'],
    cwd: agentDirectory,
  };
}
