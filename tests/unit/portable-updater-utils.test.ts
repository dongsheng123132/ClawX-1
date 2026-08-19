import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  compareVersions,
  getLocalOpenClawVersion,
  resolveManifestUrl,
  resolveSafeRelativePath,
  sha256File,
  verifySha256,
} from '@electron/utils/portable-manifest';
import { generatePortableUpdateScript, spawnPortableUpdateScript } from '@electron/utils/portable-apply';
import { createPortableUpdateState, readPortableUpdateState, writePortableUpdateState } from '@electron/utils/portable-install';
import {
  detectReleaseChannelFromVersion,
  mapUpdateChannelToReleaseChannel,
} from '@electron/utils/update-channel';

const originalExecPath = process.execPath;
const originalArgv = [...process.argv];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  Object.defineProperty(process, 'execPath', {
    value: originalExecPath,
    configurable: true,
    writable: true,
  });
  process.argv = [...originalArgv];
  vi.resetModules();
  vi.doUnmock('electron');
  vi.doUnmock('node:child_process');
});

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('update-channel utilities', () => {
  it('detects stable and prerelease channels from versions', () => {
    expect(detectReleaseChannelFromVersion('3.6.2')).toBe('latest');
    expect(detectReleaseChannelFromVersion('3.6.2-beta.1')).toBe('beta');
    expect(detectReleaseChannelFromVersion('3.6.2-alpha.3')).toBe('alpha');
  });

  it('maps persisted UI channels to release directories', () => {
    expect(mapUpdateChannelToReleaseChannel('stable')).toBe('latest');
    expect(mapUpdateChannelToReleaseChannel('beta')).toBe('beta');
    expect(mapUpdateChannelToReleaseChannel('dev')).toBe('alpha');
  });
});

describe('portable manifest utilities', () => {
  it('compares semver-style versions correctly', () => {
    expect(compareVersions('3.6.2', '3.6.1')).toBeGreaterThan(0);
    expect(compareVersions('3.6.2', '3.6.2-beta.1')).toBeGreaterThan(0);
    expect(compareVersions('2026.4.1', '2026.4.10')).toBeLessThan(0);
  });

  it('builds channel-specific manifest URLs', () => {
    expect(resolveManifestUrl('latest', 'clawx-manifest.json'))
      .toBe('https://u-claw-updates.oss-cn-shenzhen.aliyuncs.com/windows-portable/latest/clawx-manifest.json');
    expect(resolveManifestUrl('beta', 'u-claw/resources/app.asar'))
      .toBe('https://u-claw-updates.oss-cn-shenzhen.aliyuncs.com/windows-portable/beta/u-claw/resources/app.asar');
  });

  it('keeps resolved relative paths inside the intended root', async () => {
    const dir = await createTempDir('portable-path-');
    const safe = resolveSafeRelativePath(dir, 'u-claw/resources/app.asar');
    expect(safe.startsWith(dir)).toBe(true);
    expect(() => resolveSafeRelativePath(dir, '../outside.txt')).toThrow('Refusing to resolve path outside of root');
  });

  it('hashes files and reads the local OpenClaw version', async () => {
    const dir = await createTempDir('portable-utils-');
    const filePath = join(dir, 'sample.txt');
    const openClawDir = join(dir, 'openclaw');
    const expectedHash = createHash('sha256').update('portable-update').digest('hex');

    await writeFile(filePath, 'portable-update', 'utf8');
    await mkdir(openClawDir, { recursive: true });
    await writeFile(
      join(openClawDir, 'package.json'),
      `${JSON.stringify({ version: '2026.4.1' }, null, 2)}\n`,
      'utf8',
    );

    expect(await sha256File(filePath)).toBe(expectedHash);
    expect(await verifySha256(filePath, expectedHash)).toBe(true);
    expect(await getLocalOpenClawVersion(openClawDir)).toBe('2026.4.1');
  });
});

describe('portable app root resolution', () => {
  it('uses the executable directory for packaged builds', async () => {
    const execPath = 'D:\\3.6.2\\U-Claw.exe';

    Object.defineProperty(process, 'execPath', {
      value: execPath,
      configurable: true,
      writable: true,
    });

    // Pass isPackagedOverride=true so getAppRoot() takes the
    // dirname(process.execPath) branch even in non-Electron test environments.
    vi.resetModules();
    const { getAppRoot } = await import('@electron/utils/paths');
    expect(getAppRoot(true)).toBe(dirname(execPath));
  });
});

describe('portable apply utility', () => {
  it('generates a self-contained Windows update script', async () => {
    const dir = await createTempDir('portable-script-');
    const stagingDir = join(dir, 'data', '.clawx', 'portable-update-staging');
    const scriptPath = await generatePortableUpdateScript({
      appRoot: 'C:\\Apps\\U-Claw',
      stagingDir,
      executableName: 'U-Claw.exe',
      processId: 4321,
      stateFilePath: 'C:\\Apps\\U-Claw\\data\\.clawx\\portable-update-staging\\update-state.json',
      fileMappings: [
        { stagingRelPath: 'u-claw/resources/app.asar', targetRelPath: 'resources/app.asar', expectedSha256: 'deadbeef' },
      ],
      preparedOpenClawDir: 'C:\\Apps\\U-Claw\\resources\\openclaw.next\\update-1',
      openClawDir: 'C:\\Apps\\U-Claw\\resources\\openclaw',
      openClawPrevDir: 'C:\\Apps\\U-Claw\\resources\\openclaw.prev',
    });

    const script = await readFile(scriptPath, 'utf8');
    const worker = await readFile(join(dirname(scriptPath), 'apply-portable-update.ps1'), 'utf8');
    expect(scriptPath.endsWith('apply-portable-update.bat')).toBe(true);
    expect(script).toContain('powershell.exe -NoProfile -ExecutionPolicy Bypass');
    expect(worker).toContain("Write-State \"waiting-for-exit\"");
    expect(worker).toContain("Write-State \"applying-clawx-files\"");
    expect(worker).toContain("Write-State \"switching-version\"");
    expect(worker).toContain("Write-State \"cancelled\"");
    expect(worker).toContain('Test-CancelRequested');
    expect(worker).toContain('$appAsarPath = Join-Path $appRoot "resources\\app.asar"');
    expect(worker).toContain('$backupRoot = Join-Path $stagingDir "backups"');
    expect(worker).toContain('$commitMappings = @()');
    expect(worker).toContain('$mapping.Target -eq $appExePath -or $mapping.Target -eq $appAsarPath');
    expect(worker).toContain('Backup-LiveFile $mapping');
    expect(worker).toContain('Verify-CommitMapping $mapping');
    expect(worker).toContain('Restore-CommitBackups $commitMappings');
    expect(worker).toContain('Set-BackupPath "clawxAsar"');
    expect(worker).toContain('function Test-OpenClawRuntimeDir');
    expect(worker).toContain('Prepared OpenClaw directory failed runtime verification after switch');
    expect(worker).toContain('$openClawSwitched = $false');
    expect(worker).toContain('if ($openClawSwitched -and $openClawPrevDir');
    expect(worker).toContain('Move-Item -LiteralPath $preparedOpenClawDir -Destination $openClawDir');
    expect(worker).toContain('u-claw\\resources\\app.asar');
    expect(worker).toContain('openclaw.next');
    expect(worker).not.toContain('function Start-App()');
  });

  it('launches the Windows update script through a hidden wscript launcher', async () => {
    const dir = await createTempDir('portable-script-launcher-');
    const scriptDir = join(dir, 'path with spaces');
    const scriptPath = join(scriptDir, 'apply-portable-update.bat');
    const launcherPath = join(scriptDir, 'apply-portable-update.vbs');
    const spawnMock = vi.fn(() => {
      const child = new EventEmitter() as EventEmitter & { unref: ReturnType<typeof vi.fn> };
      child.unref = vi.fn();
      queueMicrotask(() => {
        child.emit('spawn');
      });
      return child;
    });

    await mkdir(scriptDir, { recursive: true });
    await writeFile(scriptPath, '@echo off\r\n', 'utf8');

    vi.resetModules();
    vi.doMock('node:child_process', () => ({
      default: {
        spawn: spawnMock,
      },
      spawn: spawnMock,
    }));

    const { spawnPortableUpdateScript: spawnPortableUpdateScriptWithMock } = await import('@electron/utils/portable-apply');
    await spawnPortableUpdateScriptWithMock(scriptPath);

    expect(spawnMock).toHaveBeenCalledWith(
      expect.stringMatching(/[\\/]wscript\.exe$/i),
      ['//B', '//Nologo', launcherPath],
      expect.objectContaining({
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }),
    );

    const launcher = await readFile(launcherPath, 'utf8');
    expect(launcher).toContain('CreateObject("WScript.Shell")');
    expect(launcher).toContain('cmd.exe');
    expect(launcher).toContain('apply-portable-update.bat');
  });

  it('runs the Windows update script when the batch path contains spaces', async () => {
    if (process.platform !== 'win32') {
      return;
    }

    const dir = await createTempDir('portable-script-spawn-');
    const scriptDir = join(dir, 'path with spaces');
    const markerPath = join(scriptDir, 'marker.txt');
    const scriptPath = join(scriptDir, 'apply-portable-update.bat');

    await mkdir(scriptDir, { recursive: true });
    await writeFile(scriptPath, `@echo off\r\necho launched>"${markerPath}"\r\n`, 'utf8');

    await spawnPortableUpdateScript(scriptPath);

    await vi.waitFor(async () => {
      await expect(readFile(markerPath, 'utf8')).resolves.toContain('launched');
    });
  });
});

describe('portable updater download flow', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('starts the portable download immediately and reuses the in-flight request', async () => {
    const rootDir = await createTempDir('portable-updater-download-');
    const payload = 'portable-download-payload';
    const expectedHash = createHash('sha256').update(payload).digest('hex');
    const fetchGate = createDeferred<void>();
    const fetchSpy = vi.fn(async () => {
      await fetchGate.promise;
      return new Response(payload, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    });

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: fetchSpy,
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: (filePath: string) => ({
        stream: createWriteStream(filePath),
        restore: () => {},
      }),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: async (filePath: string) => {
        await rm(filePath, { force: true });
      },
      resolveManifestUrl: (_channel: string, relativeUrl: string) => `https://example.test/${relativeUrl}`,
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: async (filePath: string) => (await stat(filePath)).size,
      verifySha256: vi.fn(async () => false),
    }));

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();
    const updateInfo = {
      version: '3.6.3',
      files: [],
      path: '',
      sha512: '',
      releaseDate: new Date('2026-04-09T00:00:00.000Z').toISOString(),
      releaseNotes: 'Portable update test',
    };

    (
      updater as unknown as {
        pendingUpdate: {
          channel: 'latest';
          info: typeof updateInfo;
          clawxManifest: {
            version: string;
            channel: string;
            strategy: 'files';
            files: Array<{
              path: string;
              url: string;
              sha256: string;
              size: number;
            }>;
          };
          openclawManifest: null;
          hasClawxUpdate: boolean;
          hasOpenClawUpdate: boolean;
        };
      }
    ).pendingUpdate = {
      channel: 'latest',
      info: updateInfo,
      clawxManifest: {
        version: '3.6.3',
        channel: 'latest',
        strategy: 'files',
        files: [
          {
            path: 'U-Claw.exe',
            url: 'u-claw/U-Claw.exe',
            sha256: expectedHash,
            size: Buffer.byteLength(payload),
          },
          {
            path: 'resources/app.asar',
            url: 'u-claw/resources/app.asar',
            sha256: expectedHash,
            size: Buffer.byteLength(payload),
          },
        ],
      },
      openclawManifest: null,
      hasClawxUpdate: true,
      hasOpenClawUpdate: false,
    };

    const firstDownload = updater.downloadUpdate();
    expect(updater.getStatus()).toMatchObject({
      status: 'downloading',
      info: expect.objectContaining({ version: '3.6.3' }),
    });

    const secondDownload = updater.downloadUpdate();
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    fetchGate.resolve();
    await Promise.all([firstDownload, secondDownload]);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(updater.getStatus().status).toBe('downloaded');
  });

  it('downloads into a fresh staging child when legacy staging content already exists', async () => {
    const rootDir = await createTempDir('portable-updater-staging-lock-');
    const stagingRootDir = join(rootDir, 'data', '.clawx', 'portable-update-staging');
    const legacyStagingDir = join(stagingRootDir, 'u-claw');
    const payload = 'portable-download-payload';
    const expectedHash = createHash('sha256').update(payload).digest('hex');

    await mkdir(join(legacyStagingDir, 'resources'), { recursive: true });
    await writeFile(join(legacyStagingDir, 'resources', 'app.asar'), 'stale-download', 'utf8');

    const fetchSpy = vi.fn(async () => new Response(payload, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    }));

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: fetchSpy,
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: (filePath: string) => ({
        stream: createWriteStream(filePath),
        restore: () => {},
      }),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: async (filePath: string) => {
        await rm(filePath, { force: true });
      },
      resolveManifestUrl: (_channel: string, relativeUrl: string) => `https://example.test/${relativeUrl}`,
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: async (filePath: string) => (await stat(filePath)).size,
      verifySha256: vi.fn(async () => false),
    }));

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();
    const updateInfo = {
      version: '3.6.3',
      files: [],
      path: '',
      sha512: '',
      releaseDate: new Date('2026-04-09T00:00:00.000Z').toISOString(),
      releaseNotes: 'Portable update lock regression test',
    };

    (
      updater as unknown as {
        pendingUpdate: {
          channel: 'latest';
          info: typeof updateInfo;
          clawxManifest: {
            version: string;
            channel: string;
            strategy: 'files';
            files: Array<{
              path: string;
              url: string;
              sha256: string;
              size: number;
            }>;
          };
          openclawManifest: null;
          hasClawxUpdate: boolean;
          hasOpenClawUpdate: boolean;
        };
      }
    ).pendingUpdate = {
      channel: 'latest',
      info: updateInfo,
      clawxManifest: {
        version: '3.6.3',
        channel: 'latest',
        strategy: 'files',
        files: [
          {
            path: 'U-Claw.exe',
            url: 'u-claw/U-Claw.exe',
            sha256: expectedHash,
            size: Buffer.byteLength(payload),
          },
          {
            path: 'resources/app.asar',
            url: 'u-claw/resources/app.asar',
            sha256: expectedHash,
            size: Buffer.byteLength(payload),
          },
        ],
      },
      openclawManifest: null,
      hasClawxUpdate: true,
      hasOpenClawUpdate: false,
    };

    await updater.downloadUpdate();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(updater.getStatus().status).toBe('downloaded');
    const activeStagingDir = (
      updater as unknown as {
        activeStagingDir: string | null;
      }
    ).activeStagingDir;

    expect(activeStagingDir).toBeTruthy();
    expect(activeStagingDir).not.toBe(stagingRootDir);
    expect(activeStagingDir?.startsWith(stagingRootDir)).toBe(true);

    const stagingEntries = await readdir(stagingRootDir);
    expect(stagingEntries.some((entry) => entry !== 'u-claw')).toBe(true);
    await expect(stat(join(activeStagingDir!, 'u-claw', 'resources', 'app.asar'))).resolves.toBeDefined();
  });

  it('rejects a ClawX manifest that is missing one of the atomic commit files', async () => {
    const rootDir = await createTempDir('portable-updater-manifest-');

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: vi.fn(),
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: vi.fn(),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: vi.fn(),
      resolveManifestUrl: vi.fn(),
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: vi.fn(),
      verifySha256: vi.fn(async () => false),
    }));

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();
    (
      updater as unknown as {
        pendingUpdate: {
          channel: 'latest';
          info: { version: string; files: []; path: string; sha512: string; releaseDate: string; releaseNotes: string };
          clawxManifest: {
            version: string;
            channel: string;
            strategy: 'files';
            files: Array<{ path: string; url: string; sha256: string; size: number }>;
          };
          openclawManifest: null;
          hasClawxUpdate: boolean;
          hasOpenClawUpdate: boolean;
        };
      }
    ).pendingUpdate = {
      channel: 'latest',
      info: {
        version: '3.6.3',
        files: [],
        path: '',
        sha512: '',
        releaseDate: new Date('2026-04-09T00:00:00.000Z').toISOString(),
        releaseNotes: 'missing exe regression',
      },
      clawxManifest: {
        version: '3.6.3',
        channel: 'latest',
        strategy: 'files',
        files: [
          {
            path: 'resources/app.asar',
            url: 'u-claw/resources/app.asar',
            sha256: 'abc123',
            size: 10,
          },
        ],
      },
      openclawManifest: null,
      hasClawxUpdate: true,
      hasOpenClawUpdate: false,
    };

    await expect(updater.downloadUpdate()).rejects.toThrow('Portable ClawX manifest missing required commit files');
  });

  it('relaunches into updater mode instead of preparing install in app mode', async () => {
    const rootDir = await createTempDir('portable-updater-relaunch-');
    const stagingDir = join(rootDir, 'data', '.clawx', 'portable-update-staging', 'update-1');
    const relaunchMock = vi.fn();
    const quitMock = vi.fn();
    const setQuittingMock = vi.fn();
    const spawnPortableUpdateScriptMock = vi.fn();

    process.argv = ['electron', 'dist-electron/main/index.js', '--foo=bar'];

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: quitMock,
        relaunch: relaunchMock,
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: setQuittingMock,
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: vi.fn(),
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: spawnPortableUpdateScriptMock,
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: vi.fn(),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: vi.fn(),
      resolveManifestUrl: vi.fn(),
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: vi.fn(),
      verifySha256: vi.fn(async () => false),
    }));

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();
    const state = createPortableUpdateState({
      updateId: 'update-1',
      stagingDir,
      clawxVersion: '3.6.3',
      executableName: 'U-Claw.exe',
    });
    state.phase = 'downloaded';
    await mkdir(stagingDir, { recursive: true });
    await writePortableUpdateState(state);
    (
      updater as unknown as {
        status: { status: 'downloaded' };
        activeStagingDir: string;
        activeStateFile: string;
      }
    ).status = { status: 'downloaded' };
    (
      updater as unknown as {
        activeStagingDir: string;
        activeStateFile: string;
      }
    ).activeStagingDir = stagingDir;
    (
      updater as unknown as {
        activeStagingDir: string;
        activeStateFile: string;
      }
    ).activeStateFile = state.paths.stateFile;

    await updater.quitAndInstall();

    expect(relaunchMock).toHaveBeenCalledWith(expect.objectContaining({
      args: expect.arrayContaining(['--startupMode=updater', '--updateId=update-1']),
    }));
    expect(spawnPortableUpdateScriptMock).not.toHaveBeenCalled();
    expect(setQuittingMock).toHaveBeenCalled();
    expect(quitMock).toHaveBeenCalled();

    const persisted = await readPortableUpdateState(state.paths.stateFile);
    expect(persisted?.phase).toBe('downloaded');
    expect(persisted?.requestedStartupMode).toBe('updater');
  });

  it('does not execute prepared install work outside updater mode', async () => {
    const rootDir = await createTempDir('portable-updater-app-mode-noop-');
    const generatePortableUpdateScriptMock = vi.fn();
    const prepareOpenClawUpdateMock = vi.fn();

    process.argv = ['electron', 'dist-electron/main/index.js'];

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: vi.fn(),
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: generatePortableUpdateScriptMock,
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: vi.fn(),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: vi.fn(),
      resolveManifestUrl: vi.fn(),
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: vi.fn(),
      verifySha256: vi.fn(async () => false),
    }));
    vi.doMock('@electron/utils/portable-install', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@electron/utils/portable-install')>();
      return {
        ...actual,
        prepareOpenClawUpdate: prepareOpenClawUpdateMock,
      };
    });

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();

    await expect(updater.runPreparedInstall('update-1')).resolves.toBeUndefined();
    expect(prepareOpenClawUpdateMock).not.toHaveBeenCalled();
    expect(generatePortableUpdateScriptMock).not.toHaveBeenCalled();
  });

  it('reuses persisted ClawX commit mappings after relaunch without falling back to staging scan', async () => {
    const rootDir = await createTempDir('portable-updater-commit-state-');
    process.argv = ['electron', 'dist-electron/main/index.js', '--startupMode=updater'];

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: vi.fn(),
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: vi.fn(),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: vi.fn(),
      resolveManifestUrl: vi.fn(),
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: vi.fn(),
      verifySha256: vi.fn(async () => false),
    }));

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();
    const deriveSpy = vi.spyOn(
      updater as unknown as { deriveFileMappingsFromStagingDir: (dir: string) => Promise<Array<{ targetRelPath: string }>> },
      'deriveFileMappingsFromStagingDir',
    );

    const mappings = await (
      updater as unknown as {
        resolveInstallFileMappings: (options: {
          pendingUpdate: null;
          persistedState: {
            commit: {
              clawx: Array<{ stagingRelPath: string; targetRelPath: string; expectedSha256: string }>;
            };
          };
          stagingDir: string;
        }) => Promise<Array<{ stagingRelPath: string; targetRelPath: string; expectedSha256?: string }>>;
      }
    ).resolveInstallFileMappings({
      pendingUpdate: null,
      persistedState: {
        commit: {
          clawx: [
            {
              stagingRelPath: 'u-claw/U-Claw.exe',
              targetRelPath: 'U-Claw.exe',
              expectedSha256: 'exe-hash',
            },
            {
              stagingRelPath: 'u-claw/resources/app.asar',
              targetRelPath: 'resources/app.asar',
              expectedSha256: 'asar-hash',
            },
          ],
        },
      },
      stagingDir: join(rootDir, 'staging'),
    });

    expect(mappings).toEqual([
      {
        stagingRelPath: 'u-claw/U-Claw.exe',
        targetRelPath: 'U-Claw.exe',
        expectedSha256: 'exe-hash',
      },
      {
        stagingRelPath: 'u-claw/resources/app.asar',
        targetRelPath: 'resources/app.asar',
        expectedSha256: 'asar-hash',
      },
    ]);
    expect(deriveSpy).not.toHaveBeenCalled();
  });

  it('ignores backup and helper artifacts when deriving install mappings from staging contents', async () => {
    const rootDir = await createTempDir('portable-updater-derive-mappings-');
    const stagingDir = join(rootDir, 'staging');

    process.argv = ['electron', 'dist-electron/main/index.js'];

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '4.1.1',
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: vi.fn(),
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: vi.fn(),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: vi.fn(),
      resolveManifestUrl: vi.fn(),
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: vi.fn(),
      verifySha256: vi.fn(async () => false),
    }));

    await mkdir(join(stagingDir, 'u-claw', 'resources'), { recursive: true });
    await mkdir(join(stagingDir, 'backups', 'resources'), { recursive: true });
    await mkdir(join(stagingDir, 'openclaw'), { recursive: true });
    await writeFile(join(stagingDir, 'u-claw', 'U-Claw.exe'), 'new exe', 'utf8');
    await writeFile(join(stagingDir, 'u-claw', 'resources', 'app.asar'), 'new asar', 'utf8');
    await writeFile(join(stagingDir, 'backups', 'U-Claw.exe'), 'old exe', 'utf8');
    await writeFile(join(stagingDir, 'backups', 'resources', 'app.asar'), 'old asar', 'utf8');
    await writeFile(join(stagingDir, 'update-state.json'), '{}', 'utf8');
    await writeFile(join(stagingDir, 'apply-portable-update.ps1'), '# helper', 'utf8');
    await writeFile(join(stagingDir, 'openclaw', 'openclaw.tar.gz'), 'archive', 'utf8');

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();

    const mappings = await (
      updater as unknown as {
        deriveFileMappingsFromStagingDir: (dir: string) => Promise<Array<{ stagingRelPath: string; targetRelPath: string }>>;
      }
    ).deriveFileMappingsFromStagingDir(stagingDir);

    expect(mappings.sort((left, right) => left.stagingRelPath.localeCompare(right.stagingRelPath))).toEqual([
      {
        stagingRelPath: 'u-claw/resources/app.asar',
        targetRelPath: 'resources/app.asar',
      },
      {
        stagingRelPath: 'u-claw/U-Claw.exe',
        targetRelPath: 'U-Claw.exe',
      },
    ]);
  });

  it('discards unfinished updater-mode staging when app mode restores it', async () => {
    const rootDir = await createTempDir('portable-updater-discard-failed-');
    const stagingDir = join(rootDir, 'data', '.clawx', 'portable-update-staging', 'update-restore');

    process.argv = ['electron', 'dist-electron/main/index.js'];

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: vi.fn(),
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: vi.fn(),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: vi.fn(),
      resolveManifestUrl: vi.fn(),
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: vi.fn(),
      verifySha256: vi.fn(async () => false),
    }));

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();
    const state = createPortableUpdateState({
      updateId: 'update-restore',
      stagingDir,
      clawxVersion: '3.6.3',
      openclawVersion: '2026.4.15',
      executableName: 'U-Claw.exe',
    });
    state.phase = 'preparing';
    state.requestedStartupMode = 'updater';
    await mkdir(stagingDir, { recursive: true });
    await writePortableUpdateState(state);

    await (
      updater as unknown as {
        restoreStagedUpdate: (targetUpdateId?: string) => Promise<void>;
      }
    ).restoreStagedUpdate('update-restore');

    const persisted = await readPortableUpdateState(state.paths.stateFile);
    expect(persisted).toBeNull();
    expect(updater.getStatus()).toMatchObject({
      status: 'idle',
    });
  });

  it('discards a pre-commit cancelled install when app mode restores it', async () => {
    const rootDir = await createTempDir('portable-updater-discard-cancelled-');
    const stagingDir = join(rootDir, 'data', '.clawx', 'portable-update-staging', 'update-cancelled');

    process.argv = ['electron', 'dist-electron/main/index.js'];

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: vi.fn(),
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: vi.fn(),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: vi.fn(),
      resolveManifestUrl: vi.fn(),
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: vi.fn(),
      verifySha256: vi.fn(async () => false),
    }));

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();
    const state = createPortableUpdateState({
      updateId: 'update-cancelled',
      stagingDir,
      clawxVersion: '3.6.3',
      openclawVersion: '2026.4.15',
      executableName: 'U-Claw.exe',
    });
    state.phase = 'extracting-openclaw';
    state.cancelRequested = true;
    state.error = 'Portable update cancelled';
    await mkdir(stagingDir, { recursive: true });
    await writePortableUpdateState(state);

    await (
      updater as unknown as {
        restoreStagedUpdate: (targetUpdateId?: string) => Promise<void>;
      }
    ).restoreStagedUpdate('update-cancelled');

    const persisted = await readPortableUpdateState(state.paths.stateFile);
    expect(persisted).toBeNull();
    expect(updater.getStatus()).toMatchObject({
      status: 'idle',
    });
  });

  it('discards a previously downloaded staged update when app mode restores it', async () => {
    const rootDir = await createTempDir('portable-updater-discard-downloaded-');
    const stagingDir = join(rootDir, 'data', '.clawx', 'portable-update-staging', 'update-downloaded');

    process.argv = ['electron', 'dist-electron/main/index.js'];

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: vi.fn(),
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: vi.fn(),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: vi.fn(),
      resolveManifestUrl: vi.fn(),
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: vi.fn(),
      verifySha256: vi.fn(async () => false),
    }));

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();
    const state = createPortableUpdateState({
      updateId: 'update-downloaded',
      stagingDir,
      clawxVersion: '3.6.3',
      executableName: 'U-Claw.exe',
    });
    state.phase = 'downloaded';
    await mkdir(stagingDir, { recursive: true });
    await writePortableUpdateState(state);

    await (
      updater as unknown as {
        restoreStagedUpdate: (targetUpdateId?: string) => Promise<void>;
      }
    ).restoreStagedUpdate('update-downloaded');

    expect(await readPortableUpdateState(state.paths.stateFile)).toBeNull();
    expect(updater.getStatus()).toMatchObject({
      status: 'idle',
    });
  });

  it('clears failed recovered staging before a fresh retry download in app mode', async () => {
    const rootDir = await createTempDir('portable-updater-retry-download-');
    const failedStagingDir = join(rootDir, 'data', '.clawx', 'portable-update-staging', 'update-failed');
    const payload = 'portable-retry-download-payload';
    const expectedHash = createHash('sha256').update(payload).digest('hex');
    const quitSpy = vi.fn();
    const relaunchSpy = vi.fn();

    process.argv = ['electron', 'dist-electron/main/index.js'];

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: quitSpy,
        relaunch: relaunchSpy,
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: vi.fn(async () => new Response(payload, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      })),
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: (filePath: string) => ({
        stream: createWriteStream(filePath),
        restore: () => {},
      }),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: async (filePath: string) => {
        await rm(filePath, { force: true });
      },
      resolveManifestUrl: (_channel: string, relativeUrl: string) => `https://example.test/${relativeUrl}`,
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: async (filePath: string) => (await stat(filePath)).size,
      verifySha256: vi.fn(async () => false),
    }));

    const failedState = createPortableUpdateState({
      updateId: 'update-failed',
      stagingDir: failedStagingDir,
      clawxVersion: '3.6.3',
      openclawVersion: null,
      executableName: 'U-Claw.exe',
    });
    failedState.phase = 'failed';
    failedState.error = 'Portable update did not finish in updater mode';
    await mkdir(failedStagingDir, { recursive: true });
    await writePortableUpdateState(failedState);

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();

    await (
      updater as unknown as {
        restoreStagedUpdate: (targetUpdateId?: string) => Promise<void>;
      }
    ).restoreStagedUpdate('update-failed');

    (
      updater as unknown as {
        pendingUpdate: {
          channel: 'latest';
          info: {
            version: string;
            files: [];
            path: string;
            sha512: string;
            releaseDate: string;
            releaseNotes: string;
          };
          clawxManifest: {
            version: string;
            channel: string;
            strategy: 'files';
            files: Array<{
              path: string;
              url: string;
              sha256: string;
              size: number;
            }>;
          };
          openclawManifest: null;
          hasClawxUpdate: boolean;
          hasOpenClawUpdate: boolean;
        };
      }
    ).pendingUpdate = {
      channel: 'latest',
      info: {
        version: '3.6.3',
        files: [],
        path: '',
        sha512: '',
        releaseDate: new Date('2026-04-09T00:00:00.000Z').toISOString(),
        releaseNotes: 'Portable retry download test',
      },
      clawxManifest: {
        version: '3.6.3',
        channel: 'latest',
        strategy: 'files',
        files: [
          {
            path: 'U-Claw.exe',
            url: 'u-claw/U-Claw.exe',
            sha256: expectedHash,
            size: Buffer.byteLength(payload),
          },
          {
            path: 'resources/app.asar',
            url: 'u-claw/resources/app.asar',
            sha256: expectedHash,
            size: Buffer.byteLength(payload),
          },
        ],
      },
      openclawManifest: null,
      hasClawxUpdate: true,
      hasOpenClawUpdate: false,
    };

    await updater.downloadUpdate();

    expect(await readPortableUpdateState(failedState.paths.stateFile)).toBeNull();
    expect(updater.getStatus()).toMatchObject({
      status: 'downloaded',
      installPhase: 'downloaded',
      error: undefined,
    });
    expect(quitSpy).not.toHaveBeenCalled();
    expect(relaunchSpy).not.toHaveBeenCalled();
  });

  it('maps cancelRequested mid-install state to a cancelled UI state before commit', async () => {
    const rootDir = await createTempDir('portable-updater-cancel-ui-');
    process.argv = ['electron', 'dist-electron/main/index.js', '--startupMode=updater'];

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: vi.fn(),
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: vi.fn(),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: vi.fn(),
      resolveManifestUrl: vi.fn(),
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: vi.fn(),
      verifySha256: vi.fn(async () => false),
    }));

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();
    const mapped = (
      updater as unknown as {
        mapPersistedStateToStatus: (state: {
          phase: 'extracting-openclaw';
          cancelRequested: true;
          hasCommittedSwitch: false;
          error: null;
          updateId: string;
        }) => { installPhase?: string; cancellable?: boolean; status?: string };
      }
    ).mapPersistedStateToStatus({
      phase: 'extracting-openclaw',
      cancelRequested: true,
      hasCommittedSwitch: false,
      error: null,
      updateId: 'cancel-ui-1',
    });

    expect(mapped).toMatchObject({
      status: 'downloaded',
      installPhase: 'cancelled',
      cancellable: false,
    });
  });

  it('preserves live install progress while polling the same active phase', async () => {
    const rootDir = await createTempDir('portable-updater-live-progress-');
    process.argv = ['electron', 'dist-electron/main/index.js', '--startupMode=updater'];

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: vi.fn(),
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: vi.fn(),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: vi.fn(),
      resolveManifestUrl: vi.fn(),
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: vi.fn(),
      verifySha256: vi.fn(async () => false),
    }));

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();
    (
      updater as unknown as {
        status: {
          installPhase: 'extracting-openclaw';
          stepPercent: number;
          overallPercent: number;
        };
      }
    ).status = {
      ...(updater.getStatus()),
      status: 'downloaded',
      installPhase: 'extracting-openclaw',
      stepPercent: 24,
      overallPercent: 26,
    };

    const mapped = (
      updater as unknown as {
        mapPersistedStateToStatus: (state: {
          phase: 'extracting-openclaw';
          cancelRequested: false;
          hasCommittedSwitch: false;
          error: null;
          updateId: string;
        }) => { stepPercent?: number; overallPercent?: number };
      }
    ).mapPersistedStateToStatus({
      phase: 'extracting-openclaw',
      cancelRequested: false,
      hasCommittedSwitch: false,
      error: null,
      updateId: 'live-progress-1',
    });

    expect(mapped).toMatchObject({
      stepPercent: 24,
      overallPercent: 26,
    });
  });

  it('cancels a downloaded staged update by dismissing it immediately', async () => {
    const rootDir = await createTempDir('portable-updater-cancel-downloaded-');
    const stagingDir = join(rootDir, 'data', '.clawx', 'portable-update-staging', 'update-cancel');

    process.argv = ['electron', 'dist-electron/main/index.js'];

    vi.doMock('electron', () => ({
      app: {
        isPackaged: true,
        getVersion: () => '3.6.2',
        quit: vi.fn(),
      },
      BrowserWindow: class BrowserWindow {},
    }));
    vi.doMock('@electron/utils/logger', () => ({
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@electron/main/app-state', () => ({
      setQuitting: vi.fn(),
    }));
    vi.doMock('@electron/utils/proxy-fetch', () => ({
      proxyAwareFetch: vi.fn(),
    }));
    vi.doMock('@electron/utils/portable-apply', () => ({
      generatePortableUpdateScript: vi.fn(),
      spawnPortableUpdateScript: vi.fn(),
    }));
    vi.doMock('@electron/utils/paths', () => ({
      getAppRoot: () => rootDir,
      getClawXConfigDir: () => join(rootDir, 'data', '.clawx'),
      getOpenClawDir: () => join(rootDir, 'resources', 'openclaw'),
    }));
    vi.doMock('@electron/utils/portable-manifest', () => ({
      createWriteStreamArchiveAware: vi.fn(),
      fetchPortableManifests: vi.fn(),
      getLocalOpenClawVersion: vi.fn(),
      isNewerVersion: vi.fn(),
      removeFileArchiveAware: vi.fn(),
      resolveManifestUrl: vi.fn(),
      resolveSafeRelativePath: (rootDirPath: string, relativePath: string) => (
        join(rootDirPath, ...relativePath.split(/[\\/]+/g).filter(Boolean))
      ),
      statFileSize: vi.fn(),
      verifySha256: vi.fn(async () => false),
    }));

    const { PortableUpdater } = await import('@electron/main/portable-updater');
    const updater = new PortableUpdater();
    const state = createPortableUpdateState({
      updateId: 'update-cancel',
      stagingDir,
      clawxVersion: '3.6.3',
      executableName: 'U-Claw.exe',
    });
    state.phase = 'downloaded';
    await mkdir(stagingDir, { recursive: true });
    await writePortableUpdateState(state);
    (
      updater as unknown as {
        activeStagingDir: string;
        activeStateFile: string;
      }
    ).activeStagingDir = stagingDir;
    (
      updater as unknown as {
        activeStagingDir: string;
        activeStateFile: string;
      }
    ).activeStateFile = state.paths.stateFile;

    await updater.cancelInstall();

    expect(await readPortableUpdateState(state.paths.stateFile)).toBeNull();
    expect(updater.getStatus()).toMatchObject({
      status: 'idle',
      installPhase: 'idle',
    });
  });
});
