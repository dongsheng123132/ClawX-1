import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const tempDirs: string[] = [];
const originalCwd = process.cwd();
const originalUserDataDir = process.env.CLAWX_USER_DATA_DIR;

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function importPathsFrom(root: string, userDataDir?: string) {
  vi.resetModules();
  process.chdir(root);
  if (userDataDir) {
    process.env.CLAWX_USER_DATA_DIR = userDataDir;
  } else {
    delete process.env.CLAWX_USER_DATA_DIR;
  }
  return await import('@electron/utils/paths');
}

afterEach(async () => {
  process.chdir(originalCwd);
  if (originalUserDataDir === undefined) {
    delete process.env.CLAWX_USER_DATA_DIR;
  } else {
    process.env.CLAWX_USER_DATA_DIR = originalUserDataDir;
  }
  vi.resetModules();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('portable path resolution', () => {
  it('uses normal user directories when no portable marker exists', async () => {
    const appRoot = await createTempDir('uclaw-normal-root-');
    const userDataDir = join(await createTempDir('uclaw-user-data-'), 'userData');

    const paths = await importPathsFrom(appRoot, userDataDir);

    expect(paths.getAppRoot()).toBe(appRoot);
    expect(paths.isPortableMode()).toBe(false);
    expect(paths.getOpenClawConfigDir()).toBe(join(homedir(), '.openclaw'));
    expect(paths.getClawXConfigDir()).toBe(join(homedir(), '.clawx'));
    expect(paths.getDataDir()).toBe(userDataDir);
    expect(paths.expandPath('~/.openclaw/workspace')).toBe(join(homedir(), '.openclaw', 'workspace'));
    expect(paths.getOpenClawPortableEnv()).toEqual({});
  });

  it('enables portable mode from portable.flag', async () => {
    const appRoot = await createTempDir('uclaw-portable-flag-');
    await writeFile(join(appRoot, 'portable.flag'), 'portable\n', 'utf8');

    const paths = await importPathsFrom(appRoot);

    expect(paths.isPortableMode()).toBe(true);
    expect(paths.getPortableDataDir()).toBe(join(appRoot, 'data'));
    expect(paths.getOpenClawConfigDir()).toBe(join(appRoot, 'data', '.openclaw'));
    expect(paths.getClawXConfigDir()).toBe(join(appRoot, 'data', '.clawx'));
    expect(paths.getDataDir()).toBe(join(appRoot, 'data', 'clawx-state'));
    expect(paths.expandPath('~/.openclaw/workspace')).toBe(join(appRoot, 'data', '.openclaw', 'workspace'));
    expect(paths.getOpenClawPortableEnv()).toEqual({
      OPENCLAW_HOME: join(appRoot, 'data'),
      OPENCLAW_STATE_DIR: join(appRoot, 'data', '.openclaw'),
    });
  });

  it('enables portable mode from an existing data directory', async () => {
    const appRoot = await createTempDir('uclaw-portable-data-');
    await mkdir(join(appRoot, 'data'), { recursive: true });

    const paths = await importPathsFrom(appRoot);

    expect(paths.isPortableMode()).toBe(true);
    expect(paths.getPortableDataDir()).toBe(join(appRoot, 'data'));
    expect(paths.getOpenClawConfigDir()).toBe(join(appRoot, 'data', '.openclaw'));
    expect(paths.getClawXConfigDir()).toBe(join(appRoot, 'data', '.clawx'));
    expect(paths.getDataDir()).toBe(join(appRoot, 'data', 'clawx-state'));
  });
});
