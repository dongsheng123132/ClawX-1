export type UpdateChannel = 'stable' | 'beta' | 'dev';
export type ReleaseChannel = 'latest' | 'beta' | 'alpha';

/**
 * Detect the release channel from a semver-like version string.
 * Examples:
 * - 1.0.0 -> latest
 * - 1.0.0-beta.1 -> beta
 * - 1.0.0-alpha.2 -> alpha
 */
export function detectReleaseChannelFromVersion(version: string): ReleaseChannel {
  const match = version.match(/-([a-zA-Z]+)/);
  const prerelease = match?.[1]?.toLowerCase();

  if (prerelease === 'alpha') {
    return 'alpha';
  }

  if (prerelease === 'beta') {
    return 'beta';
  }

  return 'latest';
}

/**
 * Map persisted UI channels to the concrete release directory names.
 */
export function mapUpdateChannelToReleaseChannel(channel: UpdateChannel): ReleaseChannel {
  switch (channel) {
    case 'beta':
      return 'beta';
    case 'dev':
      return 'alpha';
    case 'stable':
    default:
      return 'latest';
  }
}
