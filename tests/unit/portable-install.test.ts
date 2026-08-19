import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPortableUpdateState,
  dismissPortableUpdateState,
  prepareOpenClawUpdate,
  recoverPortableUpdateState,
  readPortableUpdateState,
  resolvePreparedOpenClawArchivePath,
  throwIfPortableUpdateCancelled,
  verifyPreparedOpenClawDir,
  writePortableUpdateState,
} from '@electron/utils/portable-install';
import tar from 'tar';

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createOpenClawArchive(rootDir: string, version: string): Promise<string> {
  const sourceDir = join(rootDir, 'openclaw-source');
  const archivePath = join(rootDir, 'staging', 'openclaw', 'openclaw.tar.gz');
  await mkdir(sourceDir, { recursive: true });
  await mkdir(join(rootDir, 'staging', 'openclaw'), { recursive: true });
  await writeFile(join(sourceDir, 'package.json'), `${JSON.stringify({ version }, null, 2)}\n`, 'utf8');
  await writeFile(join(sourceDir, 'openclaw.mjs'), 'export default "ok";\n', 'utf8');
  await tar.c({ gzip: true, file: archivePath, cwd: sourceDir }, ['.']);
  return archivePath;
}

async function createOpenClawRuntimeTree(rootDir: string, version: string, options?: { withDependency?: boolean }): Promise<string> {
  const sourceDir = join(rootDir, 'openclaw-source');
  await mkdir(join(sourceDir, 'node_modules', '@whiskeysockets', 'baileys'), { recursive: true });
  await writeFile(join(sourceDir, 'package.json'), `${JSON.stringify({
    version,
    dependencies: {
      '@whiskeysockets/baileys': '1.0.0',
    },
  }, null, 2)}\n`, 'utf8');
  await writeFile(join(sourceDir, 'openclaw.mjs'), 'export default "ok";\n', 'utf8');
  if (options?.withDependency !== false) {
    await writeFile(
      join(sourceDir, 'node_modules', '@whiskeysockets', 'baileys', 'package.json'),
      `${JSON.stringify({ name: '@whiskeysockets/baileys', version: '1.0.0' }, null, 2)}\n`,
      'utf8',
    );
  }
  return sourceDir;
}

async function createOpenClawRuntimeTreeWithExportsLockedDependency(rootDir: string, version: string): Promise<string> {
  const sourceDir = join(rootDir, 'openclaw-source-exports');
  await mkdir(join(sourceDir, 'node_modules', 'exports-locked-dep'), { recursive: true });
  await writeFile(join(sourceDir, 'package.json'), `${JSON.stringify({
    version,
    dependencies: {
      'exports-locked-dep': '1.0.0',
    },
  }, null, 2)}\n`, 'utf8');
  await writeFile(join(sourceDir, 'openclaw.mjs'), 'export default "ok";\n', 'utf8');
  await writeFile(
    join(sourceDir, 'node_modules', 'exports-locked-dep', 'package.json'),
    `${JSON.stringify({
      name: 'exports-locked-dep',
      version: '1.0.0',
      exports: {
        '.': './index.js',
      },
    }, null, 2)}\n`,
    'utf8',
  );
  await writeFile(join(sourceDir, 'node_modules', 'exports-locked-dep', 'index.js'), 'export default "ok";\n', 'utf8');
  return sourceDir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('portable install helpers', () => {
  it('prepares openclaw into a next directory and persists the path', async () => {
    const rootDir = await createTempDir('portable-install-');
    const stagingDir = join(rootDir, 'staging');
    const state = createPortableUpdateState({
      updateId: 'update-1',
      stagingDir,
      clawxVersion: '3.11.5',
      openclawVersion: '2026.4.15',
      executableName: 'U-Claw.exe',
    });
    await mkdir(join(rootDir, 'resources'), { recursive: true });
    state.paths.appRoot = rootDir;
    state.paths.stateFile = join(stagingDir, 'update-state.json');
    state.paths.openClawDir = join(rootDir, 'resources', 'openclaw');
    state.paths.openClawPrevDir = join(rootDir, 'resources', 'openclaw.prev');
    await mkdir(stagingDir, { recursive: true });
    await writePortableUpdateState(state);

    await createOpenClawRuntimeTree(rootDir, '2026.4.15');
    const archivePath = await createOpenClawArchive(rootDir, '2026.4.15');
    const prepared = await prepareOpenClawUpdate({
      stateFile: state.paths.stateFile,
      archivePath,
      expectedVersion: '2026.4.15',
    });

    expect(prepared.preparedDir.endsWith('resources\\openclaw.next\\update-1') || prepared.preparedDir.endsWith('resources/openclaw.next/update-1')).toBe(true);
    const persisted = await readPortableUpdateState(state.paths.stateFile);
    expect(persisted?.paths.preparedOpenClawDir).toBe(prepared.preparedDir);
    expect(persisted?.committed).toEqual({ clawx: false, openclaw: false });
    expect(persisted?.backups.clawxExe?.endsWith('staging\\backups\\U-Claw.exe') || persisted?.backups.clawxExe?.endsWith('staging/backups/U-Claw.exe')).toBe(true);
    expect(await readFile(join(prepared.preparedDir, 'package.json'), 'utf8')).toContain('2026.4.15');
  });

  it('rejects a prepared openclaw directory whose declared dependencies are missing', async () => {
    const rootDir = await createTempDir('portable-openclaw-verify-');
    const preparedDir = await createOpenClawRuntimeTree(rootDir, '2026.4.15', { withDependency: false });

    await expect(verifyPreparedOpenClawDir(preparedDir, '2026.4.15')).resolves.toBe(false);
  });

  it('accepts dependencies whose package.json is not export-resolvable but exists on disk', async () => {
    const rootDir = await createTempDir('portable-openclaw-exports-');
    const preparedDir = await createOpenClawRuntimeTreeWithExportsLockedDependency(rootDir, '2026.4.15');

    await expect(verifyPreparedOpenClawDir(preparedDir, '2026.4.15')).resolves.toBe(true);
  });

  it('recovers by rolling back to the previous openclaw directory after an interrupted switch', async () => {
    const rootDir = await createTempDir('portable-recovery-');
    const stagingDir = join(rootDir, 'staging');
    const openClawPrevDir = join(rootDir, 'resources', 'openclaw.prev');
    await mkdir(openClawPrevDir, { recursive: true });
    await writeFile(join(openClawPrevDir, 'package.json'), `${JSON.stringify({ version: '2026.4.14' }, null, 2)}\n`, 'utf8');
    await writeFile(join(openClawPrevDir, 'openclaw.mjs'), 'export default "old";\n', 'utf8');

    const state = createPortableUpdateState({
      updateId: 'update-2',
      stagingDir,
      openclawVersion: '2026.4.15',
    });
    state.paths.appRoot = rootDir;
    state.paths.stateFile = join(stagingDir, 'update-state.json');
    state.paths.openClawDir = join(rootDir, 'resources', 'openclaw');
    state.paths.openClawPrevDir = openClawPrevDir;
    state.phase = 'switching-version';
    await mkdir(stagingDir, { recursive: true });
    await writePortableUpdateState(state);

    const recovered = await recoverPortableUpdateState(state);
    expect(recovered.recovered).toBe(true);
    expect(recovered.state?.phase).toBe('failed');
    expect(recovered.state?.committed.openclaw).toBe(false);
    expect(await readFile(join(rootDir, 'resources', 'openclaw', 'package.json'), 'utf8')).toContain('2026.4.14');
  });

  it('dismisses staged update artifacts without touching unrelated files', async () => {
    const rootDir = await createTempDir('portable-dismiss-');
    const stagingDir = join(rootDir, 'staging');
    const preparedDir = join(rootDir, 'resources', 'openclaw.next', 'update-3');
    const state = createPortableUpdateState({
      updateId: 'update-3',
      stagingDir,
      openclawVersion: '2026.4.15',
    });
    state.paths.appRoot = rootDir;
    state.paths.stateFile = join(stagingDir, 'update-state.json');
    state.paths.preparedOpenClawDir = preparedDir;
    await mkdir(preparedDir, { recursive: true });
    await mkdir(stagingDir, { recursive: true });
    await writePortableUpdateState(state);
    await writeFile(join(rootDir, 'keep.txt'), 'keep', 'utf8');

    await dismissPortableUpdateState(state);

    await expect(readFile(join(rootDir, 'keep.txt'), 'utf8')).resolves.toBe('keep');
  });

  it('dismisses staged update artifacts even when backup app.asar is not a valid asar package', async () => {
    const rootDir = await createTempDir('portable-dismiss-invalid-asar-');
    const stagingDir = join(rootDir, 'staging');
    const state = createPortableUpdateState({
      updateId: 'update-invalid-asar',
      stagingDir,
      clawxVersion: '4.1.1',
      executableName: 'U-Claw.exe',
    });
    state.paths.appRoot = rootDir;
    state.paths.stateFile = join(stagingDir, 'update-state.json');
    await mkdir(join(stagingDir, 'backups', 'resources'), { recursive: true });
    await writePortableUpdateState(state);
    await writeFile(state.backups.clawxAsar!, 'not-a-real-asar-package', 'utf8');

    await expect(dismissPortableUpdateState(state)).resolves.toBeUndefined();
  });

  it('resolves a staged openclaw archive from persisted state or by scanning staging contents', async () => {
    const rootDir = await createTempDir('portable-archive-path-');
    const stagingDir = join(rootDir, 'staging');
    const state = createPortableUpdateState({
      updateId: 'update-4',
      stagingDir,
      openclawVersion: '2026.4.15',
    });
    state.paths.appRoot = rootDir;
    state.paths.stateFile = join(stagingDir, 'update-state.json');
    await mkdir(join(stagingDir, 'openclaw', 'nested'), { recursive: true });
    await writePortableUpdateState(state);

    const archivePath = join(stagingDir, 'openclaw', 'nested', 'package.tar.gz');
    await writeFile(archivePath, 'archive', 'utf8');

    const resolvedWithoutStatePath = await resolvePreparedOpenClawArchivePath(state);
    expect(resolvedWithoutStatePath).toBe(archivePath);

    state.paths.openClawArchivePath = archivePath;
    const resolvedWithStatePath = await resolvePreparedOpenClawArchivePath(state);
    expect(resolvedWithStatePath).toBe(archivePath);
  });

  it('marks an interrupted ClawX commit as failed when backups remain on disk', async () => {
    const rootDir = await createTempDir('portable-clawx-recovery-');
    const stagingDir = join(rootDir, 'staging');
    const state = createPortableUpdateState({
      updateId: 'update-5',
      stagingDir,
      clawxVersion: '3.11.5',
      executableName: 'U-Claw.exe',
    });
    state.paths.appRoot = rootDir;
    state.paths.stateFile = join(stagingDir, 'update-state.json');
    state.phase = 'clawx-backed-up';
    await mkdir(join(stagingDir, 'backups', 'resources'), { recursive: true });
    await writePortableUpdateState(state);
    await writeFile(join(stagingDir, 'backups', 'U-Claw.exe'), 'old exe', 'utf8');

    const recovered = await recoverPortableUpdateState(state);
    expect(recovered.recovered).toBe(false);
    expect(recovered.resumeAvailable).toBe(false);
    expect(recovered.state?.phase).toBe('failed');
    expect(recovered.state?.error).toContain('Portable ClawX commit did not complete');
  });

  it('throws once a persisted update has been cancellation-requested', async () => {
    const rootDir = await createTempDir('portable-cancel-check-');
    const stagingDir = join(rootDir, 'staging');
    const state = createPortableUpdateState({
      updateId: 'update-6',
      stagingDir,
      clawxVersion: '3.11.5',
      executableName: 'U-Claw.exe',
    });
    state.cancelRequested = true;
    await mkdir(stagingDir, { recursive: true });
    await writePortableUpdateState(state);

    await expect(throwIfPortableUpdateCancelled(state.paths.stateFile)).rejects.toThrow('Portable update cancelled');
  });
});
