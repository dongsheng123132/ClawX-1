import { createHash } from 'node:crypto';
import {
  createReadStream as createNodeReadStream,
  createWriteStream as createNodeWriteStream,
  existsSync as nodeExistsSync,
} from 'node:fs';
import { readFile, rm as nodeRm, stat as nodeStat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { proxyAwareFetch } from './proxy-fetch';
import {
  detectReleaseChannelFromVersion,
  mapUpdateChannelToReleaseChannel,
  type ReleaseChannel,
  type UpdateChannel,
} from './update-channel';

const require = createRequire(import.meta.url);

// v2 channel: the v0.4.9+ line publishes here; the legacy v3.11 line keeps
// using .../windows-portable so old differential updates can never cross.
export const PORTABLE_UPDATE_BASE_URL = 'https://u-claw-updates.oss-cn-shenzhen.aliyuncs.com/windows-portable';

type ArchiveFsLike = Pick<
  typeof import('node:fs'),
  'createReadStream' | 'createWriteStream' | 'existsSync' | 'stat' | 'unlink'
>;
type ProcessWithNoAsar = NodeJS.Process & { noAsar?: boolean };

let cachedArchiveFs: ArchiveFsLike | null | undefined;

export interface PortableManifestFile {
  path: string;
  sha256: string;
  size: number;
  url: string;
}

export interface ClawXManifest {
  version: string;
  channel: string;
  releaseDate?: string;
  releaseNotes?: string;
  platform?: string;
  arch?: string;
  strategy: 'files';
  files: PortableManifestFile[];
}

export interface OpenClawManifest {
  version: string;
  channel: string;
  strategy: 'archive';
  releaseDate?: string;
  releaseNotes?: string;
  archive: {
    url: string;
    size: number;
    sha256: string;
    extractTo: string;
  };
}

export interface PortableManifestBundle {
  clawx: ClawXManifest | null;
  openclaw: OpenClawManifest | null;
}

export function detectPortableChannel(version: string): ReleaseChannel {
  return detectReleaseChannelFromVersion(version);
}

export function mapPortableChannel(channel: UpdateChannel): ReleaseChannel {
  return mapUpdateChannelToReleaseChannel(channel);
}

export function getPortableChannelBaseUrl(channel: ReleaseChannel): string {
  return `${PORTABLE_UPDATE_BASE_URL}/${channel}`;
}

export function resolveManifestUrl(channel: ReleaseChannel, relativeUrl: string): string {
  return new URL(relativeUrl.replace(/\\/g, '/'), `${getPortableChannelBaseUrl(channel)}/`).toString();
}

async function fetchJsonOrNull<T>(url: string): Promise<T | null> {
  const response = await proxyAwareFetch(url, {
    cache: 'no-store',
    headers: {
      'cache-control': 'no-cache',
      pragma: 'no-cache',
    },
  });

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
  }

  return await response.json() as T;
}

export async function fetchPortableManifests(channel: ReleaseChannel): Promise<PortableManifestBundle> {
  const [clawx, openclaw] = await Promise.all([
    fetchJsonOrNull<ClawXManifest>(resolveManifestUrl(channel, 'clawx-manifest.json')),
    fetchJsonOrNull<OpenClawManifest>(resolveManifestUrl(channel, 'openclaw-manifest.json')),
  ]);

  if (!clawx && !openclaw) {
    throw new Error(`No portable update manifests found for channel "${channel}"`);
  }

  return { clawx, openclaw };
}

function isAsarArchivePath(filePath: string): boolean {
  return /\.asar$/i.test(filePath);
}

function getArchiveFs(): ArchiveFsLike | null {
  if (cachedArchiveFs !== undefined) {
    return cachedArchiveFs;
  }

  try {
    cachedArchiveFs = require('original-fs') as ArchiveFsLike;
  } catch {
    cachedArchiveFs = null;
  }

  return cachedArchiveFs;
}

function withNoAsar<T>(enabled: boolean, task: () => T): T {
  if (!enabled) {
    return task();
  }

  const electronProcess = process as ProcessWithNoAsar;
  const previousNoAsar = electronProcess.noAsar;
  electronProcess.noAsar = true;

  try {
    return task();
  } finally {
    electronProcess.noAsar = previousNoAsar;
  }
}

async function withNoAsarAsync<T>(enabled: boolean, task: () => Promise<T>): Promise<T> {
  if (!enabled) {
    return await task();
  }

  const electronProcess = process as ProcessWithNoAsar;
  const previousNoAsar = electronProcess.noAsar;
  electronProcess.noAsar = true;

  try {
    return await task();
  } finally {
    electronProcess.noAsar = previousNoAsar;
  }
}

function existsArchiveAware(filePath: string): boolean {
  if (!isAsarArchivePath(filePath)) {
    return nodeExistsSync(filePath);
  }

  const archiveFs = getArchiveFs();
  if (archiveFs) {
    return archiveFs.existsSync(filePath);
  }

  return withNoAsar(true, () => nodeExistsSync(filePath));
}

function createReadStreamArchiveAware(filePath: string): {
  stream: ReturnType<typeof createNodeReadStream>;
  restore: () => void;
} {
  if (!isAsarArchivePath(filePath)) {
    return {
      stream: createNodeReadStream(filePath),
      restore: () => {},
    };
  }

  const archiveFs = getArchiveFs();
  if (archiveFs) {
    return {
      stream: archiveFs.createReadStream(filePath),
      restore: () => {},
    };
  }

  const electronProcess = process as ProcessWithNoAsar;
  const previousNoAsar = electronProcess.noAsar;
  electronProcess.noAsar = true;

  try {
    return {
      stream: createNodeReadStream(filePath),
      restore: () => {
        electronProcess.noAsar = previousNoAsar;
      },
    };
  } catch (error) {
    electronProcess.noAsar = previousNoAsar;
    throw error;
  }
}

export function createWriteStreamArchiveAware(filePath: string): {
  stream: ReturnType<typeof createNodeWriteStream>;
  restore: () => void;
} {
  if (!isAsarArchivePath(filePath)) {
    return {
      stream: createNodeWriteStream(filePath),
      restore: () => {},
    };
  }

  const archiveFs = getArchiveFs();
  if (archiveFs) {
    return {
      stream: archiveFs.createWriteStream(filePath),
      restore: () => {},
    };
  }

  const electronProcess = process as ProcessWithNoAsar;
  const previousNoAsar = electronProcess.noAsar;
  electronProcess.noAsar = true;

  try {
    return {
      stream: createNodeWriteStream(filePath),
      restore: () => {
        electronProcess.noAsar = previousNoAsar;
      },
    };
  } catch (error) {
    electronProcess.noAsar = previousNoAsar;
    throw error;
  }
}

export async function sha256File(filePath: string): Promise<string> {
  return await new Promise<string>((resolvePromise, reject) => {
    const hash = createHash('sha256');
    const { stream, restore } = createReadStreamArchiveAware(filePath);
    let restored = false;

    const finalizeRestore = () => {
      if (restored) {
        return;
      }

      restored = true;
      restore();
    };

    stream.on('error', (error) => {
      finalizeRestore();
      reject(error);
    });
    stream.on('data', (chunk) => {
      hash.update(chunk);
    });
    stream.on('end', () => {
      finalizeRestore();
      resolvePromise(hash.digest('hex'));
    });
    stream.on('close', finalizeRestore);
  });
}

export async function verifySha256(filePath: string, expectedHash: string): Promise<boolean> {
  if (!existsArchiveAware(filePath)) {
    return false;
  }

  const actualHash = await sha256File(filePath);
  return actualHash.toLowerCase() === expectedHash.toLowerCase();
}

export async function statFileSize(filePath: string): Promise<number> {
  if (!isAsarArchivePath(filePath)) {
    return (await nodeStat(filePath)).size;
  }

  const archiveFs = getArchiveFs();
  if (archiveFs) {
    return await new Promise<number>((resolvePromise, reject) => {
      archiveFs.stat(filePath, (error, stats) => {
        if (error) {
          reject(error);
          return;
        }

        resolvePromise(stats.size);
      });
    });
  }

  return await withNoAsarAsync(true, async () => (await nodeStat(filePath)).size);
}

export async function removeFileArchiveAware(filePath: string): Promise<void> {
  if (!isAsarArchivePath(filePath)) {
    await nodeRm(filePath, { force: true });
    return;
  }

  const archiveFs = getArchiveFs();
  if (archiveFs) {
    await new Promise<void>((resolvePromise, reject) => {
      archiveFs.unlink(filePath, (error) => {
        if (error && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
          reject(error);
          return;
        }

        resolvePromise();
      });
    });
    return;
  }

  await withNoAsarAsync(true, async () => {
    await nodeRm(filePath, { force: true });
  });
}

function parseNumericPart(value: string | undefined): number {
  if (!value) {
    return 0;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function splitVersion(version: string): { main: string[]; prerelease: string[] } {
  const trimmed = version.trim().replace(/\+.*$/, '');
  const [mainPart, prereleasePart = ''] = trimmed.split('-', 2);

  return {
    main: mainPart.split('.').filter(Boolean),
    prerelease: prereleasePart.split('.').filter(Boolean),
  };
}

function comparePrereleaseToken(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);

  if (leftNumeric && rightNumeric) {
    return parseNumericPart(left) - parseNumericPart(right);
  }

  if (leftNumeric) {
    return -1;
  }

  if (rightNumeric) {
    return 1;
  }

  return left.localeCompare(right);
}

export function compareVersions(leftVersion: string, rightVersion: string): number {
  const left = splitVersion(leftVersion);
  const right = splitVersion(rightVersion);
  const mainLength = Math.max(left.main.length, right.main.length);

  for (let index = 0; index < mainLength; index += 1) {
    const diff = parseNumericPart(left.main[index]) - parseNumericPart(right.main[index]);
    if (diff !== 0) {
      return diff;
    }
  }

  if (left.prerelease.length === 0 && right.prerelease.length === 0) {
    return 0;
  }

  if (left.prerelease.length === 0) {
    return 1;
  }

  if (right.prerelease.length === 0) {
    return -1;
  }

  const prereleaseLength = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < prereleaseLength; index += 1) {
    const leftToken = left.prerelease[index];
    const rightToken = right.prerelease[index];

    if (leftToken == null) {
      return -1;
    }

    if (rightToken == null) {
      return 1;
    }

    const diff = comparePrereleaseToken(leftToken, rightToken);
    if (diff !== 0) {
      return diff;
    }
  }

  return 0;
}

export function isNewerVersion(localVersion: string, remoteVersion: string): boolean {
  return compareVersions(remoteVersion, localVersion) > 0;
}

export async function getLocalOpenClawVersion(openClawDir: string): Promise<string | null> {
  try {
    const packageJsonPath = join(openClawDir, 'package.json');
    const raw = await readFile(packageJsonPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

export function resolveSafeRelativePath(rootDir: string, relativePath: string): string {
  const normalizedRelativePath = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolvedRoot = resolve(rootDir);
  const resolvedPath = resolve(resolvedRoot, normalizedRelativePath);
  const safeRootPrefix = `${resolvedRoot}${resolvedRoot.endsWith(sep) ? '' : sep}`;
  const normalizedRoot = resolvedRoot.toLowerCase();
  const normalizedPath = resolvedPath.toLowerCase();

  if (normalizedPath !== normalizedRoot && !normalizedPath.startsWith(safeRootPrefix.toLowerCase())) {
    throw new Error(`Refusing to resolve path outside of root: ${relativePath}`);
  }

  return resolvedPath;
}
