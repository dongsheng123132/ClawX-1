import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  cp,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const defaultRepoRoot = resolve(__dirname, '..');
export const portableAsarDownloadFileName = 'app.asar.download';

function assertExists(targetPath, label) {
  if (!existsSync(targetPath)) {
    throw new Error(`${label} not found: ${targetPath}`);
  }
}

async function sha256File(filePath) {
  const buffer = await readFile(filePath);
  return createHash('sha256').update(buffer).digest('hex');
}

async function fileDescriptor(filePath, relativePath, url) {
  const [fileStats, sha256] = await Promise.all([
    stat(filePath),
    sha256File(filePath),
  ]);

  return {
    path: relativePath,
    sha256,
    size: fileStats.size,
    url,
  };
}

async function ensureCleanDir(dirPath) {
  await rm(dirPath, { recursive: true, force: true });
  await mkdir(dirPath, { recursive: true });
}

async function createOpenClawArchive({ repoRoot, openClawDir, openClawOutputDir, openClawArchivePath }) {
  await mkdir(openClawOutputDir, { recursive: true });
  await rm(openClawArchivePath, { force: true });

  // On Windows, prefer the System32 bsdtar: Git's GNU tar misparses drive
  // letters (C:\...) as remote host specs and fails with "Cannot connect".
  const tarBin = process.platform === 'win32' && process.env.SystemRoot
    ? join(process.env.SystemRoot, 'System32', 'tar.exe')
    : 'tar';
  await execFileAsync(
    tarBin,
    ['-czf', openClawArchivePath, '-C', openClawDir, '.'],
    { cwd: repoRoot },
  );
}

export async function generatePortableManifestBundle(options = {}) {
  const repoRoot = options.repoRoot ? resolve(options.repoRoot) : defaultRepoRoot;
  const releaseDir = options.releaseDir ? resolve(options.releaseDir) : join(repoRoot, 'release');
  const sourceRoot = options.sourceRoot ? resolve(options.sourceRoot) : join(releaseDir, 'win-unpacked');
  const outputRoot = options.outputRoot ? resolve(options.outputRoot) : join(releaseDir, 'windows-portable', 'latest');
  const uClawOutputDir = join(outputRoot, 'u-claw');
  const openClawOutputDir = join(outputRoot, 'openclaw');

  const rootPackageJsonPath = join(repoRoot, 'package.json');
  const appExePath = join(sourceRoot, 'U-Claw.exe');
  const appAsarPath = join(sourceRoot, 'resources', 'app.asar');
  const openClawDir = join(sourceRoot, 'resources', 'openclaw');
  const openClawPackageJsonPath = join(openClawDir, 'package.json');
  const openClawArchivePath = join(openClawOutputDir, 'openclaw.tar.gz');
  const publishedAppAsarPath = join(uClawOutputDir, 'resources', portableAsarDownloadFileName);

  assertExists(sourceRoot, 'Portable build output');
  assertExists(appExePath, 'Portable executable');
  assertExists(appAsarPath, 'Portable app.asar');
  assertExists(openClawPackageJsonPath, 'Bundled OpenClaw package.json');

  const rootPkg = JSON.parse(await readFile(rootPackageJsonPath, 'utf8'));
  const openClawPkg = JSON.parse(await readFile(openClawPackageJsonPath, 'utf8'));

  await ensureCleanDir(outputRoot);
  await mkdir(join(uClawOutputDir, 'resources'), { recursive: true });

  await cp(appExePath, join(uClawOutputDir, 'U-Claw.exe'));
  await cp(appAsarPath, publishedAppAsarPath);
  await createOpenClawArchive({ repoRoot, openClawDir, openClawOutputDir, openClawArchivePath });

  const clawxManifest = {
    version: rootPkg.version,
    channel: 'latest',
    releaseDate: new Date().toISOString(),
    platform: 'win32',
    arch: 'x64',
    strategy: 'files',
    files: [
      await fileDescriptor(
        join(uClawOutputDir, 'U-Claw.exe'),
        'U-Claw.exe',
        'u-claw/U-Claw.exe',
      ),
      await fileDescriptor(
        publishedAppAsarPath,
        'resources/app.asar',
        `u-claw/resources/${portableAsarDownloadFileName}`,
      ),
    ],
  };

  const openclawArchiveStats = await stat(openClawArchivePath);
  const openclawManifest = {
    version: openClawPkg.version,
    channel: 'latest',
    strategy: 'archive',
    archive: {
      url: 'openclaw/openclaw.tar.gz',
      size: openclawArchiveStats.size,
      sha256: await sha256File(openClawArchivePath),
      extractTo: 'resources/openclaw',
    },
  };

  await writeFile(
    join(outputRoot, 'clawx-manifest.json'),
    `${JSON.stringify(clawxManifest, null, 2)}\n`,
    'utf8',
  );
  await writeFile(
    join(outputRoot, 'openclaw-manifest.json'),
    `${JSON.stringify(openclawManifest, null, 2)}\n`,
    'utf8',
  );

  return {
    outputRoot,
    appVersion: rootPkg.version,
    openClawVersion: openClawPkg.version,
    clawxManifest,
    openclawManifest,
  };
}
