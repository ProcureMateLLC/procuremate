export function updateChannel(platform: NodeJS.Platform, architecture: string): string {
  return platform === 'darwin' ? `latest-${architecture}` : 'latest';
}
