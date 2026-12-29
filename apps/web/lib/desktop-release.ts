const RELEASES_ROOT = 'https://github.com/ProcureMateLLC/procuremate-releases/releases';
const RELEASES_API =
  'https://api.github.com/repos/ProcureMateLLC/procuremate-releases/releases/latest';
export const DESKTOP_RELEASE_TIMEOUT_MS = 4_000;
// Keep the marketing page current at launch without fetching GitHub per visitor.
export const DESKTOP_RELEASE_REVALIDATE_SECONDS = 60;

function releaseAsset(tagName: string, name: string): string {
  return `${RELEASES_ROOT}/download/${tagName}/${name}`;
}

export const DESKTOP_RELEASES_PAGE = `${RELEASES_ROOT}/latest`;

const REQUIRED_ASSETS = [
  'ProcureMate-win-x64.exe',
  'ProcureMate-mac-arm64.dmg',
  'ProcureMate-mac-x64.dmg',
] as const;

export interface DesktopDownloads {
  windowsX64: string;
  macosArm64: string;
  macosX64: string;
}

export interface DesktopRelease {
  tagName: string;
  version: string;
  downloads: DesktopDownloads;
}

export type DesktopReleaseUnavailableReason =
  'timeout' | 'forbidden' | 'upstream' | 'invalid-response' | 'network';

export type DesktopReleaseState =
  | { status: 'available'; release: DesktopRelease }
  | { status: 'unpublished' }
  | { status: 'unavailable'; reason: DesktopReleaseUnavailableReason };

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

type DesktopReleaseParseResult =
  | { status: 'available'; release: DesktopRelease }
  | { status: 'unpublished' }
  | { status: 'invalid-response' };

function parseDesktopReleaseResult(value: unknown): DesktopReleaseParseResult {
  const release = asRecord(value);
  if (!release || typeof release.draft !== 'boolean' || typeof release.prerelease !== 'boolean') {
    return { status: 'invalid-response' };
  }
  if (release.draft || release.prerelease) return { status: 'unpublished' };

  if (typeof release.tag_name !== 'string' || !Array.isArray(release.assets)) {
    return { status: 'invalid-response' };
  }
  const tagName = release.tag_name;
  const match = /^desktop-v(\d+\.\d+\.\d+)$/.exec(tagName);
  if (!match) return { status: 'unpublished' };

  const assets = release.assets.map(asRecord);
  if (
    assets.some(
      (asset) =>
        !asset ||
        typeof asset.name !== 'string' ||
        typeof asset.state !== 'string' ||
        typeof asset.browser_download_url !== 'string',
    )
  ) {
    return { status: 'invalid-response' };
  }

  const requiredAssets = REQUIRED_ASSETS.map((name) => ({
    name,
    expectedUrl: releaseAsset(tagName, name),
    matches: assets.filter((asset) => asset?.name === name),
  }));
  if (requiredAssets.some(({ matches }) => matches.length === 0)) {
    return { status: 'unpublished' };
  }
  if (requiredAssets.some(({ matches }) => matches.length !== 1)) {
    return { status: 'invalid-response' };
  }
  if (requiredAssets.some(({ matches }) => matches[0]?.state !== 'uploaded')) {
    return { status: 'unpublished' };
  }
  if (
    requiredAssets.some(
      ({ expectedUrl, matches }) => matches[0]?.browser_download_url !== expectedUrl,
    )
  ) {
    return { status: 'invalid-response' };
  }

  return {
    status: 'available',
    release: {
      tagName,
      version: match[1]!,
      downloads: {
        windowsX64: requiredAssets[0]!.expectedUrl,
        macosArm64: requiredAssets[1]!.expectedUrl,
        macosX64: requiredAssets[2]!.expectedUrl,
      },
    },
  };
}

export function parseDesktopRelease(value: unknown): DesktopRelease | null {
  const result = parseDesktopReleaseResult(value);
  return result.status === 'available' ? result.release : null;
}

export interface LoadDesktopReleaseOptions {
  /** Bypass Next's release cache for launch-critical migration pages. */
  fresh?: boolean;
}

export async function loadDesktopRelease(
  options: LoadDesktopReleaseOptions = {},
): Promise<DesktopReleaseState> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DESKTOP_RELEASE_TIMEOUT_MS);
  try {
    const response = await fetch(RELEASES_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: controller.signal,
      ...(options.fresh
        ? { cache: 'no-store' as const }
        : { next: { revalidate: DESKTOP_RELEASE_REVALIDATE_SECONDS } }),
    });
    if (response.status === 404) return { status: 'unpublished' };
    if (response.status === 403) return { status: 'unavailable', reason: 'forbidden' };
    if (!response.ok) return { status: 'unavailable', reason: 'upstream' };

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        status: 'unavailable',
        reason: controller.signal.aborted ? 'timeout' : 'invalid-response',
      };
    }
    const result = parseDesktopReleaseResult(payload);
    if (result.status === 'invalid-response') {
      return { status: 'unavailable', reason: 'invalid-response' };
    }
    return result;
  } catch {
    return {
      status: 'unavailable',
      reason: controller.signal.aborted ? 'timeout' : 'network',
    };
  } finally {
    clearTimeout(timeout);
  }
}
