import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import tar from 'tar';
import { writeFileAtomic } from './atomic-write';
import { getAppRoot } from './paths';
import { removeFileArchiveAware } from './portable-manifest';

export type PortableInstallPhase =
  | 'idle'
  | 'downloaded'
  | 'waiting-for-exit'
  | 'preparing'
  | 'extracting-openclaw'
  | 'verifying-openclaw'
  | 'applying-clawx-files'
  | 'clawx-backed-up'
  | 'clawx-switched'
  | 'clawx-verified'
  | 'openclaw-switched'
  | 'switching-version'
  | 'cleanup'
  | 'relaunching'
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface PortableUpdateState {
  updateId: string;
  phase: PortableInstallPhase;
  startedAt: string;
  updatedAt: string;
  requestedStartupMode?: 'app' | 'updater' | null;
  cancelRequested: boolean;
  hasCommittedSwitch: boolean;
  committed: {
    clawx: boolean;
    openclaw: boolean;
  };
  targetVersions: {
    clawx?: string | null;
    openclaw?: string | null;
  };
  paths: {
    appRoot: string;
    stagingDir: string;
    stateFile: string;
    openClawArchivePath?: string | null;
    preparedOpenClawDir?: string | null;
    openClawDir?: string | null;
    openClawPrevDir?: string | null;
    clawxExePath?: string | null;
    clawxAsarPath?: string | null;
  };
  backups: {
    clawxExe?: string | null;
    clawxAsar?: string | null;
  };
  commit?: {
    clawx?: Array<{
      stagingRelPath: string;
      targetRelPath: string;
      expectedSha256?: string | null;
    }>;
  };
  error?: string | null;
}

export interface PreparedOpenClawResult {
  preparedDir: string;
  entryCount: number;
}

export interface PortableRecoveryResult {
  state: PortableUpdateState | null;
  recovered: boolean;
  resumeAvailable: boolean;
}

export function getPortableUpdateStatePath(stagingDir: string): string {
  return join(stagingDir, 'update-state.json');
}

export function createPortableUpdateState(init: {
  updateId: string;
  stagingDir: string;
  clawxVersion?: string | null;
  openclawVersion?: string | null;
  executableName?: string | null;
}): PortableUpdateState {
  const now = new Date().toISOString();
  const appRoot = getAppRoot();
  const executableName = init.executableName ?? 'U-Claw.exe';
  return {
    updateId: init.updateId,
    phase: 'idle',
    startedAt: now,
    updatedAt: now,
    requestedStartupMode: null,
    cancelRequested: false,
    hasCommittedSwitch: false,
    committed: {
      clawx: false,
      openclaw: false,
    },
    targetVersions: {
      clawx: init.clawxVersion ?? null,
      openclaw: init.openclawVersion ?? null,
    },
    paths: {
      appRoot,
      stagingDir: init.stagingDir,
      stateFile: getPortableUpdateStatePath(init.stagingDir),
      openClawArchivePath: null,
      preparedOpenClawDir: null,
      openClawDir: join(appRoot, 'resources', 'openclaw'),
      openClawPrevDir: join(appRoot, 'resources', 'openclaw.prev'),
      clawxExePath: join(appRoot, executableName),
      clawxAsarPath: join(appRoot, 'resources', 'app.asar'),
    },
    backups: {
      clawxExe: join(init.stagingDir, 'backups', executableName),
      clawxAsar: join(init.stagingDir, 'backups', 'resources', 'app.asar'),
    },
    commit: {
      clawx: [],
    },
    error: null,
  };
}

function normalizePortableUpdateState(state: PortableUpdateState): PortableUpdateState {
  const appRoot = state.paths?.appRoot ?? getAppRoot();
  const clawxExePath = state.paths?.clawxExePath ?? join(appRoot, 'U-Claw.exe');
  const clawxAsarPath = state.paths?.clawxAsarPath ?? join(appRoot, 'resources', 'app.asar');
  const hasCommittedSwitch = Boolean(
    state.hasCommittedSwitch
    || state.committed?.clawx
    || state.committed?.openclaw
  );

  return {
    ...state,
    hasCommittedSwitch,
    requestedStartupMode: state.requestedStartupMode ?? null,
    committed: {
      clawx: state.committed?.clawx === true,
      openclaw: state.committed?.openclaw === true,
    },
    paths: {
      ...state.paths,
      appRoot,
      stateFile: state.paths?.stateFile ?? getPortableUpdateStatePath(state.paths?.stagingDir ?? ''),
      openClawDir: state.paths?.openClawDir ?? join(appRoot, 'resources', 'openclaw'),
      openClawPrevDir: state.paths?.openClawPrevDir ?? join(appRoot, 'resources', 'openclaw.prev'),
      clawxExePath,
      clawxAsarPath,
    },
    backups: {
      clawxExe: state.backups?.clawxExe ?? join(state.paths?.stagingDir ?? '', 'backups', clawxExePath.split(/[\\/]/).pop() ?? 'U-Claw.exe'),
      clawxAsar: state.backups?.clawxAsar ?? join(state.paths?.stagingDir ?? '', 'backups', 'resources', 'app.asar'),
    },
    commit: {
      clawx: Array.isArray(state.commit?.clawx)
        ? state.commit!.clawx.filter((mapping) => Boolean(mapping?.stagingRelPath && mapping?.targetRelPath))
        : [],
    },
  };
}

export async function writePortableUpdateState(state: PortableUpdateState): Promise<void> {
  const nextState: PortableUpdateState = normalizePortableUpdateState({
    ...state,
    updatedAt: new Date().toISOString(),
  });
  await writeFileAtomic(nextState.paths.stateFile, `${JSON.stringify(nextState, null, 2)}\n`);
}

export async function readPortableUpdateState(stateFile: string): Promise<PortableUpdateState | null> {
  try {
    const raw = await readFile(stateFile, 'utf8');
    const parsed = JSON.parse(raw) as PortableUpdateState;
    if (!parsed || typeof parsed !== 'object' || !parsed.paths?.stagingDir) {
      return null;
    }
    return normalizePortableUpdateState(parsed);
  } catch {
    return null;
  }
}

export async function updatePortableUpdateState(
  stateFile: string,
  updater: (current: PortableUpdateState) => PortableUpdateState,
): Promise<PortableUpdateState | null> {
  const current = await readPortableUpdateState(stateFile);
  if (!current) {
    return null;
  }
  const next = updater(current);
  await writePortableUpdateState(next);
  return next;
}

export async function findLatestPortableUpdateState(stagingRootDir: string): Promise<PortableUpdateState | null> {
  try {
    const { readdir } = await import('node:fs/promises');
    const entries = await readdir(stagingRootDir, { withFileTypes: true });
    const states: PortableUpdateState[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const state = await readPortableUpdateState(join(stagingRootDir, entry.name, 'update-state.json'));
      if (state) states.push(state);
    }
    states.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return states[0] ?? null;
  } catch {
    return null;
  }
}

export async function requestPortableUpdateCancellation(stateFile: string): Promise<PortableUpdateState | null> {
  return await updatePortableUpdateState(stateFile, (current) => ({
    ...current,
    cancelRequested: true,
  }));
}

export async function throwIfPortableUpdateCancelled(stateFile: string): Promise<void> {
  const state = await readPortableUpdateState(stateFile);
  if (state?.cancelRequested) {
    throw new Error('Portable update cancelled');
  }
}

function assertNotCancelled(state: PortableUpdateState): void {
  if (state.cancelRequested) {
    throw new Error('Portable update cancelled');
  }
}

function isCancellationRequestedSync(stateFile: string): boolean {
  try {
    const raw = readFileSync(stateFile, 'utf8');
    const parsed = JSON.parse(raw) as { cancelRequested?: boolean };
    return parsed.cancelRequested === true;
  } catch {
    return false;
  }
}

export async function verifyPreparedOpenClawDir(preparedDir: string, expectedVersion: string | null | undefined): Promise<boolean> {
  try {
    const packageJsonPath = join(preparedDir, 'package.json');
    const entryPath = join(preparedDir, 'openclaw.mjs');
    if (!existsSync(packageJsonPath) || !existsSync(entryPath)) {
      return false;
    }
    const pkg = JSON.parse(await readFile(packageJsonPath, 'utf8')) as {
      version?: string;
      dependencies?: Record<string, string>;
    };
    if (expectedVersion && pkg.version !== expectedVersion) {
      return false;
    }
    for (const depName of Object.keys(pkg.dependencies ?? {})) {
      const depSegments = depName.split('/');
      const depPackageJsonPath = join(preparedDir, 'node_modules', ...depSegments, 'package.json');
      if (!existsSync(depPackageJsonPath)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function prepareOpenClawUpdate(options: {
  stateFile: string;
  archivePath: string;
  expectedVersion: string | null | undefined;
  onProgress?: (stepPercent: number, entryIndex: number, entryCount: number) => void;
}): Promise<PreparedOpenClawResult> {
  const state = await readPortableUpdateState(options.stateFile);
  if (!state) {
    throw new Error('Portable update state not found');
  }

  const preparedRoot = join(state.paths.appRoot, 'resources', 'openclaw.next');
  const preparedDir = join(preparedRoot, state.updateId);

  await rm(preparedDir, { recursive: true, force: true });
  await mkdir(preparedRoot, { recursive: true });
  await mkdir(preparedDir, { recursive: true });

  const entries: string[] = [];
  await tar.t({
    file: options.archivePath,
    onentry: (entry) => {
      entries.push(entry.path);
    },
  });

  let completed = 0;
  await tar.x({
    file: options.archivePath,
    cwd: preparedDir,
    strict: true,
    onentry: () => {
      if (isCancellationRequestedSync(options.stateFile)) {
        throw new Error('Portable update cancelled');
      }
      completed += 1;
      const total = Math.max(entries.length, 1);
      options.onProgress?.((completed / total) * 100, completed, total);
    },
  });

  const refreshed = await readPortableUpdateState(options.stateFile);
  if (!refreshed) {
    throw new Error('Portable update state missing after extract');
  }
  assertNotCancelled(refreshed);

  if (!(await verifyPreparedOpenClawDir(preparedDir, options.expectedVersion))) {
    throw new Error('Prepared OpenClaw directory failed verification');
  }

  await writePortableUpdateState({
    ...refreshed,
    paths: {
      ...refreshed.paths,
      preparedOpenClawDir: preparedDir,
    },
  });

  return {
    preparedDir,
    entryCount: entries.length,
  };
}

export async function recoverPortableUpdateState(state: PortableUpdateState): Promise<PortableRecoveryResult> {
  state = normalizePortableUpdateState(state);
  const preparedDir = state.paths.preparedOpenClawDir ?? null;
  const openClawDir = state.paths.openClawDir ?? join(state.paths.appRoot, 'resources', 'openclaw');
  const openClawPrevDir = state.paths.openClawPrevDir ?? join(state.paths.appRoot, 'resources', 'openclaw.prev');
  const clawxBackupsExist = Boolean(
    (state.backups.clawxExe && await pathExists(state.backups.clawxExe))
    || (state.backups.clawxAsar && await pathExists(state.backups.clawxAsar))
  );

  if (state.phase === 'completed') {
    return { state, recovered: false, resumeAvailable: false };
  }

  if (state.phase === 'switching-version' || state.phase === 'cleanup' || state.phase === 'relaunching') {
    const preparedValid = preparedDir
      ? await verifyPreparedOpenClawDir(preparedDir, state.targetVersions.openclaw)
      : false;
    const currentValid = await verifyPreparedOpenClawDir(openClawDir, state.targetVersions.openclaw);
    const prevValid = await verifyPreparedOpenClawDir(openClawPrevDir, null);

    if (!currentValid && !preparedValid && prevValid) {
      await rm(openClawDir, { recursive: true, force: true });
      await rename(openClawPrevDir, openClawDir);
      const rolledBack = {
        ...state,
        phase: 'failed' as const,
        hasCommittedSwitch: false,
        committed: {
          ...state.committed,
          openclaw: false,
        },
        error: 'Recovered old OpenClaw version after interrupted switch',
      };
      await writePortableUpdateState(rolledBack);
      return { state: rolledBack, recovered: true, resumeAvailable: false };
    }

    if (!currentValid && preparedValid) {
      await rm(openClawDir, { recursive: true, force: true });
      await rename(preparedDir!, openClawDir);
    }

    const finalCurrentValid = await verifyPreparedOpenClawDir(openClawDir, state.targetVersions.openclaw);
    if (finalCurrentValid) {
      await rm(openClawPrevDir, { recursive: true, force: true });
      const completedState = {
        ...state,
        phase: 'completed' as const,
        hasCommittedSwitch: state.committed.clawx || state.committed.openclaw || true,
        committed: {
          ...state.committed,
          openclaw: true,
        },
        error: null,
      };
      await writePortableUpdateState(completedState);
      return { state: completedState, recovered: true, resumeAvailable: false };
    }
  }

  if (clawxBackupsExist && !state.committed.clawx) {
    const failedState = {
      ...state,
      phase: 'failed' as const,
      hasCommittedSwitch: state.committed.openclaw,
      error: state.error ?? 'Portable ClawX commit did not complete; backups are still available',
    };
    await writePortableUpdateState(failedState);
    return { state: failedState, recovered: false, resumeAvailable: false };
  }

  const resumeAvailable = state.phase !== 'cancelled' && state.phase !== 'failed';
  return { state, recovered: false, resumeAvailable };
}

export async function dismissPortableUpdateState(state: PortableUpdateState): Promise<void> {
  await rm(state.paths.stagingDir, { recursive: true, force: true });
  if (state.paths.preparedOpenClawDir) {
    await rm(state.paths.preparedOpenClawDir, { recursive: true, force: true });
  }
  if (state.backups.clawxExe) {
    await rm(state.backups.clawxExe, { force: true });
  }
  if (state.backups.clawxAsar) {
    await removeFileArchiveAware(state.backups.clawxAsar);
  }
}

export async function copyFileWithParents(sourcePath: string, targetPath: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  await cp(sourcePath, targetPath, { force: true });
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function resolvePreparedOpenClawArchivePath(state: PortableUpdateState): Promise<string | null> {
  const explicitPath = state.paths.openClawArchivePath;
  if (explicitPath && await pathExists(explicitPath)) {
    return explicitPath;
  }

  const candidates = [
    join(state.paths.stagingDir, 'openclaw', 'openclaw.tar.gz'),
    join(state.paths.stagingDir, 'openclaw.tar.gz'),
  ];

  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }

  const discovered = await findOpenClawArchiveRecursive(join(state.paths.stagingDir, 'openclaw'));
  if (discovered) {
    return discovered;
  }

  return null;
}

async function findOpenClawArchiveRecursive(rootDir: string): Promise<string | null> {
  if (!(await pathExists(rootDir))) {
    return null;
  }

  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const nested = await findOpenClawArchiveRecursive(entryPath);
      if (nested) {
        return nested;
      }
      continue;
    }

    if (/\.tar\.gz$/i.test(entry.name)) {
      return entryPath;
    }
  }

  return null;
}
