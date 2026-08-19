import { app, BrowserWindow } from 'electron';
import type { UpdateInfo, ProgressInfo } from 'electron-updater';
import { EventEmitter } from 'events';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { logger } from '../utils/logger';
import { setQuitting } from './app-state';
import { proxyAwareFetch } from '../utils/proxy-fetch';
import { captureTelemetryEvent } from '../utils/telemetry';
import {
  createWriteStreamArchiveAware,
  fetchPortableManifests,
  getLocalOpenClawVersion,
  isNewerVersion,
  removeFileArchiveAware,
  resolveManifestUrl,
  resolveSafeRelativePath,
  statFileSize,
  verifySha256,
  type ClawXManifest,
  type OpenClawManifest,
} from '../utils/portable-manifest';
import { generatePortableUpdateScript, spawnPortableUpdateScript, type PortableFileMapping } from '../utils/portable-apply';
import { getAppRoot, getClawXConfigDir, getOpenClawDir } from '../utils/paths';
import {
  createPortableUpdateState,
  dismissPortableUpdateState,
  findLatestPortableUpdateState,
  getPortableUpdateStatePath,
  prepareOpenClawUpdate,
  readPortableUpdateState,
  recoverPortableUpdateState,
  resolvePreparedOpenClawArchivePath,
  requestPortableUpdateCancellation,
  throwIfPortableUpdateCancelled,
  type PortableUpdateState,
  writePortableUpdateState,
} from '../utils/portable-install';
import {
  detectReleaseChannelFromVersion,
  mapUpdateChannelToReleaseChannel,
  type ReleaseChannel,
  type UpdateChannel,
} from '../utils/update-channel';
import type { IUpdater, UpdateStatus } from './updater';

interface PendingPortableUpdate {
  channel: ReleaseChannel;
  info: UpdateInfo;
  clawxManifest: ClawXManifest | null;
  openclawManifest: OpenClawManifest | null;
  hasClawxUpdate: boolean;
  hasOpenClawUpdate: boolean;
}

interface DownloadPlanItem {
  url: string;
  targetPath: string;
  expectedSha256: string;
  size: number;
}

const CLAWX_COMMIT_TARGETS = ['U-Claw.exe', 'resources/app.asar'] as const;

function createProgressInfo(
  total: number,
  transferred: number,
  delta: number,
  startedAt: number,
): ProgressInfo {
  const elapsedSeconds = Math.max((Date.now() - startedAt) / 1000, 0.001);

  return {
    total,
    delta,
    transferred,
    percent: total > 0 ? (transferred / total) * 100 : 100,
    bytesPerSecond: transferred / elapsedSeconds,
  };
}

function buildPortableUpdateInfo(
  currentVersion: string,
  localOpenClawVersion: string | null,
  clawxManifest: ClawXManifest | null,
  openclawManifest: OpenClawManifest | null,
  hasClawxUpdate: boolean,
  hasOpenClawUpdate: boolean,
): UpdateInfo {
  const releaseDate =
    clawxManifest?.releaseDate
    ?? openclawManifest?.releaseDate
    ?? new Date().toISOString();

  const notes: string[] = [];
  if (hasClawxUpdate && clawxManifest) {
    notes.push(`U-Claw: ${currentVersion} -> ${clawxManifest.version}`);
  }
  if (hasOpenClawUpdate && openclawManifest) {
    notes.push(`OpenClaw: ${localOpenClawVersion ?? 'unknown'} -> ${openclawManifest.version}`);
  }
  if (clawxManifest?.releaseNotes) {
    notes.push(clawxManifest.releaseNotes);
  }
  if (openclawManifest?.releaseNotes) {
    notes.push(openclawManifest.releaseNotes);
  }

  return {
    version: hasClawxUpdate && clawxManifest
      ? clawxManifest.version
      : openclawManifest?.version ?? currentVersion,
    files: [],
    path: '',
    sha512: '',
    releaseDate,
    releaseNotes: notes.length > 0 ? notes.join('\n') : null,
  };
}

export class PortableUpdater extends EventEmitter implements IUpdater {
  private mainWindow: BrowserWindow | null = null;
  private status: UpdateStatus = { status: 'idle' };
  private autoInstallTimer: NodeJS.Timeout | null = null;
  private autoInstallCountdown = 0;
  private autoDownload = false;
  private currentChannel: ReleaseChannel = detectReleaseChannelFromVersion(app.getVersion());
  private pendingUpdate: PendingPortableUpdate | null = null;
  private downloadPromise: Promise<void> | null = null;
  private installPromise: Promise<void> | null = null;
  private activeStagingDir: string | null = null;
  private activeStateFile: string | null = null;
  private stagedRecoveryState: PortableUpdateState | null = null;
  private statePollTimer: NodeJS.Timeout | null = null;
  private readonly stagingRootDir = resolveSafeRelativePath(getClawXConfigDir(), 'portable-update-staging');

  private static readonly AUTO_INSTALL_DELAY_SECONDS = 5;

  constructor() {
    super();

    this.on('error', (error: Error) => {
      logger.error('[PortableUpdater] emitted error:', error);
    });

    logger.info(
      `[PortableUpdater] initialized for version=${app.getVersion()} channel=${this.currentChannel} stagingRootDir=${this.stagingRootDir}`,
    );
    void this.restoreStagedUpdate().catch((error) => {
      const err = error instanceof Error ? error : new Error(String(error));
      this.updateStatus({ status: 'error', error: err.message });
      this.emit('error', err);
    });
  }

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
    this.emitCurrentStatus();
  }

  getStatus(): UpdateStatus {
    return this.status;
  }

  private isUpdaterStartupMode(): boolean {
    return process.argv.some((arg) => arg === '--startupMode=updater' || arg === '--startupMode=installer');
  }

  private updateStatus(newStatus: Partial<UpdateStatus>): void {
    this.status = {
      status: newStatus.status ?? this.status.status,
      info: Object.prototype.hasOwnProperty.call(newStatus, 'info') ? newStatus.info : this.status.info,
      progress: Object.prototype.hasOwnProperty.call(newStatus, 'progress') ? newStatus.progress : this.status.progress,
      error: Object.prototype.hasOwnProperty.call(newStatus, 'error') ? newStatus.error : this.status.error,
      installPhase: Object.prototype.hasOwnProperty.call(newStatus, 'installPhase') ? newStatus.installPhase : this.status.installPhase,
      stepLabel: Object.prototype.hasOwnProperty.call(newStatus, 'stepLabel') ? newStatus.stepLabel : this.status.stepLabel,
      stepPercent: Object.prototype.hasOwnProperty.call(newStatus, 'stepPercent') ? newStatus.stepPercent : this.status.stepPercent,
      overallPercent: Object.prototype.hasOwnProperty.call(newStatus, 'overallPercent') ? newStatus.overallPercent : this.status.overallPercent,
      cancellable: Object.prototype.hasOwnProperty.call(newStatus, 'cancellable') ? newStatus.cancellable : this.status.cancellable,
      updateId: Object.prototype.hasOwnProperty.call(newStatus, 'updateId') ? newStatus.updateId : this.status.updateId,
      resumeDetected: Object.prototype.hasOwnProperty.call(newStatus, 'resumeDetected') ? newStatus.resumeDetected : this.status.resumeDetected,
    };

    this.emitCurrentStatus();
    this.emit('status-changed', this.status);
  }

  private emitCurrentStatus(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('update:status-changed', this.status);
    }
  }

  private sendAutoInstallCountdown(payload: { seconds: number; cancelled?: boolean }): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('update:auto-install-countdown', payload);
    }
  }

  async checkForUpdates(): Promise<UpdateInfo | null> {
    return await this.checkForUpdatesInternal();
  }

  private async checkForUpdatesInternal(options: { skipAutoDownload?: boolean } = {}): Promise<UpdateInfo | null> {
    if (!app.isPackaged) {
      const error = 'Update check skipped (dev mode - app is not packaged)';
      this.updateStatus({ status: 'error', error });
      return null;
    }

    if (process.platform !== 'win32') {
      const error = `Portable updates are only supported on Windows. Current platform: ${process.platform}`;
      this.updateStatus({ status: 'error', error });
      return null;
    }

    this.updateStatus({ status: 'checking', error: undefined, progress: undefined });
    this.emit('checking-for-update');

    try {
      const manifests = await fetchPortableManifests(this.currentChannel);
      const currentVersion = app.getVersion();
      const localOpenClawVersion = await getLocalOpenClawVersion(getOpenClawDir());

      const hasClawxUpdate = manifests.clawx
        ? isNewerVersion(currentVersion, manifests.clawx.version)
        : false;
      const hasOpenClawUpdate = manifests.openclaw
        ? (localOpenClawVersion == null || isNewerVersion(localOpenClawVersion, manifests.openclaw.version))
        : false;

      if (!hasClawxUpdate && !hasOpenClawUpdate) {
        this.pendingUpdate = null;
        this.updateStatus({ status: 'not-available', info: undefined, progress: undefined, error: undefined });
        this.emit('update-not-available', { version: currentVersion });
        return null;
      }

      const info = buildPortableUpdateInfo(
        currentVersion,
        localOpenClawVersion,
        manifests.clawx,
        manifests.openclaw,
        hasClawxUpdate,
        hasOpenClawUpdate,
      );

      this.pendingUpdate = {
        channel: this.currentChannel,
        info,
        clawxManifest: manifests.clawx,
        openclawManifest: manifests.openclaw,
        hasClawxUpdate,
        hasOpenClawUpdate,
      };

      this.updateStatus({ status: 'available', info, progress: undefined, error: undefined });
      this.emit('update-available', info);
      captureTelemetryEvent('portable_update_available', {
        from_version: currentVersion,
        to_version: manifests.clawx?.version ?? null,
        openclaw_from: localOpenClawVersion ?? null,
        openclaw_to: manifests.openclaw?.version ?? null,
        channel: this.currentChannel,
      });

      if (this.isAutoDownloadEnabled() && !options.skipAutoDownload) {
        await this.downloadUpdate();
      }

      return info;
    } catch (error) {
      const normalizedError = error as Error;
      this.updateStatus({ status: 'error', error: normalizedError.message || String(error) });
      this.emit('error', normalizedError);
      captureTelemetryEvent('portable_update_error', {
        stage: 'check',
        message: normalizedError.message || String(error),
        channel: this.currentChannel,
      });
      throw error;
    }
  }

  async downloadUpdate(): Promise<void> {
    if (this.downloadPromise) {
      logger.info('[PortableUpdater] download already in progress; reusing existing request');
      return await this.downloadPromise;
    }

    const downloadPromise = (async () => {
      const pendingUpdate = this.pendingUpdate ?? await this.ensurePendingUpdate();

      if (!pendingUpdate) {
        throw new Error('No portable update is available to download');
      }

      this.clearAutoInstallTimer();
      this.updateStatus({
        status: 'downloading',
        info: pendingUpdate.info,
        progress: undefined,
        error: undefined,
      });

      try {
        await this.clearInactiveRecoveredStateBeforeDownload();
        const stagingDir = await this.prepareDownloadStagingDir(pendingUpdate.info.version);
        const state = createPortableUpdateState({
          updateId: basename(stagingDir),
          stagingDir,
          clawxVersion: pendingUpdate.clawxManifest?.version ?? pendingUpdate.info.version,
          openclawVersion: pendingUpdate.hasOpenClawUpdate
            ? (pendingUpdate.openclawManifest?.version ?? null)
            : null,
          executableName: basename(process.execPath),
        });
        await writePortableUpdateState({
          ...state,
          phase: 'preparing',
          paths: {
            ...state.paths,
            openClawArchivePath: pendingUpdate.hasOpenClawUpdate && pendingUpdate.openclawManifest
              ? resolveSafeRelativePath(stagingDir, pendingUpdate.openclawManifest.archive.url)
              : state.paths.openClawArchivePath,
          },
          commit: {
            clawx: pendingUpdate.hasClawxUpdate && pendingUpdate.clawxManifest
              ? this.buildClawXFileMappings(pendingUpdate.clawxManifest)
              : [],
          },
        });
        this.activeStateFile = state.paths.stateFile;
        const downloadPlan = await this.buildDownloadPlan(pendingUpdate, stagingDir);
        const totalBytes = downloadPlan.reduce((sum, item) => sum + item.size, 0);
        const startedAt = Date.now();
        let transferred = 0;

        if (downloadPlan.length === 0) {
          await this.setPersistedInstallPhase('downloaded');
          this.updateStatus({
            status: 'downloaded',
            info: pendingUpdate.info,
            progress: undefined,
            error: undefined,
            installPhase: 'downloaded',
            stepLabel: 'ready',
            stepPercent: 100,
            overallPercent: 100,
            cancellable: false,
            updateId: basename(stagingDir),
            resumeDetected: false,
          });
          this.emit('update-downloaded', pendingUpdate.info);
          captureTelemetryEvent('portable_update_downloaded', {
            to_version: pendingUpdate.info.version,
            from_version: app.getVersion(),
            channel: pendingUpdate.channel,
            cache_hit: true,
            bytes: 0,
          });

          if (this.isAutoDownloadEnabled()) {
            this.startAutoInstallCountdown();
          }
          return;
        }

        this.updateStatus({
          status: 'downloading',
          info: pendingUpdate.info,
          progress: createProgressInfo(totalBytes, 0, 0, startedAt),
          error: undefined,
          installPhase: 'preparing',
          stepLabel: 'downloading',
          stepPercent: 0,
          overallPercent: 0,
          cancellable: false,
          updateId: basename(stagingDir),
          resumeDetected: false,
        });

        for (const item of downloadPlan) {
          await this.downloadPlanItem(item, startedAt, totalBytes, (delta) => {
            transferred += delta;
            this.updateStatus({
              status: 'downloading',
              info: pendingUpdate.info,
              progress: createProgressInfo(totalBytes, transferred, delta, startedAt),
              error: undefined,
            });
          });
        }

        this.updateStatus({
          status: 'downloaded',
          info: pendingUpdate.info,
          progress: createProgressInfo(totalBytes, totalBytes, 0, startedAt),
          error: undefined,
          installPhase: 'downloaded',
          stepLabel: 'ready',
          stepPercent: 100,
          overallPercent: 100,
          cancellable: false,
          updateId: basename(stagingDir),
          resumeDetected: false,
        });
        await this.setPersistedInstallPhase('downloaded');
        this.emit('update-downloaded', pendingUpdate.info);
        captureTelemetryEvent('portable_update_downloaded', {
          to_version: pendingUpdate.info.version,
          from_version: app.getVersion(),
          channel: pendingUpdate.channel,
          cache_hit: false,
          bytes: totalBytes,
          duration_ms: Date.now() - startedAt,
        });

        if (this.isAutoDownloadEnabled()) {
          this.startAutoInstallCountdown();
        }
      } catch (error) {
        const normalizedError = error as Error;
        if (this.activeStateFile) {
          await this.updatePersistedState((state) => ({
            ...state,
            phase: normalizedError.message === 'Portable update cancelled' ? 'cancelled' : 'failed',
            error: normalizedError.message || String(error),
          })).catch(() => {});
        }
        this.updateStatus({ status: 'error', info: pendingUpdate.info, error: normalizedError.message || String(error) });
        this.emit('error', normalizedError);
        captureTelemetryEvent('portable_update_error', {
          stage: 'download',
          message: normalizedError.message || String(error),
          to_version: pendingUpdate.info.version,
          from_version: app.getVersion(),
          channel: pendingUpdate.channel,
        });
        throw error;
      }
    })();

    this.downloadPromise = downloadPromise;

    try {
      await downloadPromise;
    } finally {
      if (this.downloadPromise === downloadPromise) {
        this.downloadPromise = null;
      }
    }
  }

  async quitAndInstall(): Promise<void> {
    if (this.status.status !== 'downloaded') {
      throw new Error('Portable update is not ready to install');
    }

    if (!this.isUpdaterStartupMode()) {
      const stagingDir = this.activeStagingDir;
      if (!stagingDir || !existsSync(stagingDir)) {
        throw new Error(`Portable update staging directory not found: ${stagingDir ?? this.stagingRootDir}`);
      }

      const updateId = basename(stagingDir);
      await this.updatePersistedState((state) => ({
        ...state,
        phase: 'downloaded',
        requestedStartupMode: 'updater',
        cancelRequested: false,
        error: null,
      }));
      this.clearAutoInstallTimer();
      app.relaunch({
        args: this.buildUpdaterRelaunchArgs(updateId),
      });
      setQuitting();
      app.quit();
      return;
    }

    await this.runPreparedInstall();
  }

  async runPreparedInstall(updateId?: string): Promise<void> {
    if (!this.isUpdaterStartupMode()) {
      return;
    }

    const stagingDir = this.activeStagingDir;
    if (!stagingDir || !existsSync(stagingDir) || (updateId && basename(stagingDir) !== updateId)) {
      await this.restoreStagedUpdate(updateId);
    }

    const resolvedStagingDir = this.activeStagingDir;
    if (!resolvedStagingDir || !existsSync(resolvedStagingDir)) {
      throw new Error(`Portable update staging directory not found: ${resolvedStagingDir ?? this.stagingRootDir}`);
    }

    const stateFile = this.activeStateFile ?? getPortableUpdateStatePath(resolvedStagingDir);
    const activeUpdateId = basename(resolvedStagingDir);

    if (this.installPromise) {
      return await this.installPromise;
    }

    const installPromise = (async () => {
      try {
        const persistedState = await readPortableUpdateState(stateFile);
        if (!persistedState) {
          throw new Error(`Portable update state missing: ${stateFile}`);
        }
        const pendingUpdate = this.pendingUpdate;
        const recoveredPreparedDir = persistedState?.paths.preparedOpenClawDir ?? null;
        await this.updatePersistedState((state) => ({
          ...state,
          phase: 'preparing',
          cancelRequested: false,
          error: null,
        }));

        this.updateStatus({
          status: 'downloaded',
          info: pendingUpdate?.info,
          error: undefined,
          installPhase: 'preparing',
          stepLabel: 'preparing',
          stepPercent: 0,
          overallPercent: 5,
          cancellable: true,
          updateId: activeUpdateId,
          resumeDetected: false,
        });
        this.startStatePolling();
        await throwIfPortableUpdateCancelled(stateFile);

        let preparedOpenClawDir: string | null = recoveredPreparedDir;

        const recoveredArchivePath = persistedState
          ? await resolvePreparedOpenClawArchivePath(persistedState)
          : null;
        const shouldPrepareOpenClaw = Boolean(
          pendingUpdate?.hasOpenClawUpdate
          || recoveredPreparedDir
          || (
            persistedState?.targetVersions.openclaw
            && recoveredArchivePath
          ),
        );

        if (shouldPrepareOpenClaw) {
          const expectedVersion = pendingUpdate?.openclawManifest?.version ?? persistedState?.targetVersions.openclaw;
          const archivePath = recoveredArchivePath;
          if (!archivePath) {
            const fallbackPath = pendingUpdate?.openclawManifest?.archive.url
              ? resolveSafeRelativePath(resolvedStagingDir, pendingUpdate.openclawManifest.archive.url)
              : resolveSafeRelativePath(resolvedStagingDir, 'openclaw/openclaw.tar.gz');
            throw new Error(`Portable OpenClaw archive missing: ${fallbackPath}`);
          }
          await this.updatePersistedState((state) => ({
            ...state,
            phase: 'extracting-openclaw',
            paths: {
              ...state.paths,
              openClawArchivePath: archivePath,
            },
          }));
          this.updateStatus({
            installPhase: 'extracting-openclaw',
            stepLabel: 'extracting-openclaw',
            stepPercent: 0,
            overallPercent: 15,
            cancellable: true,
          });
          const prepared = await prepareOpenClawUpdate({
            stateFile,
            archivePath,
            expectedVersion,
            onProgress: (stepPercent) => {
              this.updateStatus({
                status: 'downloaded',
                info: pendingUpdate?.info,
                installPhase: 'extracting-openclaw',
                stepLabel: 'extracting-openclaw',
                stepPercent,
                overallPercent: 15 + Math.round(stepPercent * 0.45),
                cancellable: true,
              });
            },
          });
          preparedOpenClawDir = prepared.preparedDir;
          await this.updatePersistedState((state) => ({
            ...state,
            phase: 'verifying-openclaw',
            paths: {
              ...state.paths,
              preparedOpenClawDir,
            },
          }));
          this.updateStatus({
            installPhase: 'verifying-openclaw',
            stepLabel: 'verifying-openclaw',
            stepPercent: 100,
            overallPercent: 65,
            cancellable: true,
          });
          await throwIfPortableUpdateCancelled(stateFile);
        }

        await throwIfPortableUpdateCancelled(stateFile);
        const fileMappings = await this.resolveInstallFileMappings({
          pendingUpdate,
          persistedState,
          stagingDir: resolvedStagingDir,
        });

        await this.updatePersistedState((state) => ({
          ...state,
          phase: 'waiting-for-exit',
          paths: {
            ...state.paths,
            preparedOpenClawDir,
          },
        }));

        this.updateStatus({
          installPhase: 'waiting-for-exit',
          stepLabel: 'waiting-for-exit',
          stepPercent: 100,
          overallPercent: 80,
          cancellable: false,
        });
        await throwIfPortableUpdateCancelled(stateFile);

        const scriptPath = await generatePortableUpdateScript({
          appRoot: getAppRoot(),
          stagingDir: resolvedStagingDir,
          executableName: basename(process.execPath),
          processId: process.pid,
          stateFilePath: stateFile,
          fileMappings,
          preparedOpenClawDir,
          openClawDir: join(getAppRoot(), 'resources', 'openclaw'),
          openClawPrevDir: join(getAppRoot(), 'resources', 'openclaw.prev'),
        });

        logger.info(`[PortableUpdater] launching updater worker script: ${scriptPath}`);
        captureTelemetryEvent('portable_update_install_triggered', {
          from_version: app.getVersion(),
          to_version: pendingUpdate?.info.version ?? null,
          channel: pendingUpdate?.channel ?? this.currentChannel,
          has_clawx: pendingUpdate?.hasClawxUpdate ?? false,
          has_openclaw: pendingUpdate?.hasOpenClawUpdate ?? false,
        });
        await spawnPortableUpdateScript(scriptPath);
        this.clearAutoInstallTimer();
        setQuitting();
        app.quit();
      } catch (error) {
        const normalizedError = error as Error;
        await this.updatePersistedState((state) => ({
          ...state,
          phase: normalizedError.message === 'Portable update cancelled' ? 'cancelled' : 'failed',
          error: normalizedError.message || String(error),
        })).catch(() => {});
        this.updateStatus({
          status: normalizedError.message === 'Portable update cancelled' ? 'downloaded' : 'error',
          error: normalizedError.message || String(error),
          installPhase: normalizedError.message === 'Portable update cancelled' ? 'cancelled' : 'failed',
          stepLabel: normalizedError.message === 'Portable update cancelled' ? 'cancelled' : 'failed',
          cancellable: false,
        });
        throw error;
      }
    })();

    this.installPromise = installPromise;
    try {
      await installPromise;
    } finally {
      if (this.installPromise === installPromise) {
        this.installPromise = null;
      }
    }
  }

  setChannel(channel: UpdateChannel): void {
    this.currentChannel = mapUpdateChannelToReleaseChannel(channel);
    this.pendingUpdate = null;
    logger.info(`[PortableUpdater] channel set to ${this.currentChannel} (from ${channel})`);
  }

  setAutoDownload(enable: boolean): void {
    this.autoDownload = enable;
  }

  cancelAutoInstall(): void {
    this.clearAutoInstallTimer();
    this.sendAutoInstallCountdown({ seconds: -1, cancelled: true });
  }

  async resumeInstall(): Promise<void> {
    if (this.isUpdaterStartupMode()) {
      await this.runPreparedInstall();
      return;
    }
    await this.quitAndInstall();
  }

  async cancelInstall(): Promise<void> {
    if (!this.activeStateFile) {
      return;
    }
    const currentState = await readPortableUpdateState(this.activeStateFile);
    if (currentState?.phase === 'downloaded') {
      await this.dismissStagedUpdate();
      return;
    }
    const nextState = await requestPortableUpdateCancellation(this.activeStateFile);
    if (nextState) {
      this.stagedRecoveryState = nextState;
      this.updateStatus({
        status: 'downloaded',
        installPhase: 'cancelled',
        stepLabel: 'cancelled',
        stepPercent: 0,
        overallPercent: 0,
        cancellable: false,
        resumeDetected: false,
        error: undefined,
      });
    }
  }

  async dismissStagedUpdate(): Promise<void> {
    const state = this.activeStateFile
      ? await readPortableUpdateState(this.activeStateFile)
      : this.stagedRecoveryState;
    if (!state) {
      return;
    }
    await dismissPortableUpdateState(state);
    this.activeStateFile = null;
    this.activeStagingDir = null;
    this.stagedRecoveryState = null;
    this.stopStatePolling();
    this.updateStatus({
      status: 'idle',
      info: undefined,
      progress: undefined,
      error: undefined,
      installPhase: 'idle',
      stepLabel: undefined,
      stepPercent: undefined,
      overallPercent: undefined,
      cancellable: false,
      updateId: undefined,
      resumeDetected: false,
    });
  }

  getCurrentVersion(): string {
    return app.getVersion();
  }

  private async clearInactiveRecoveredStateBeforeDownload(): Promise<void> {
    if (this.isUpdaterStartupMode()) {
      return;
    }

    const state = this.activeStateFile
      ? await readPortableUpdateState(this.activeStateFile)
      : this.stagedRecoveryState;

    if (!state || !['failed', 'cancelled', 'completed'].includes(state.phase)) {
      return;
    }

    await dismissPortableUpdateState(state);
    this.activeStateFile = null;
    this.activeStagingDir = null;
    this.stagedRecoveryState = null;
    this.stopStatePolling();
  }

  private async ensurePendingUpdate(): Promise<PendingPortableUpdate | null> {
    if (this.pendingUpdate) {
      return this.pendingUpdate;
    }

    await this.checkForUpdatesInternal({ skipAutoDownload: true });
    return this.pendingUpdate;
  }

  private async buildDownloadPlan(
    pendingUpdate: PendingPortableUpdate,
    stagingDir: string,
  ): Promise<DownloadPlanItem[]> {
    const plan: DownloadPlanItem[] = [];
    const appRoot = getAppRoot();

    if (pendingUpdate.hasClawxUpdate && pendingUpdate.clawxManifest) {
      const clawxFiles = this.getRequiredClawXManifestFiles(pendingUpdate.clawxManifest);
      for (const file of clawxFiles) {
        const localPath = resolveSafeRelativePath(appRoot, file.path);
        const isCurrentFile = await verifySha256(localPath, file.sha256);

        if (!isCurrentFile) {
          plan.push({
            url: resolveManifestUrl(pendingUpdate.channel, file.url),
            targetPath: resolveSafeRelativePath(stagingDir, file.url),
            expectedSha256: file.sha256,
            size: file.size,
          });
        }
      }
    }

    if (pendingUpdate.hasOpenClawUpdate && pendingUpdate.openclawManifest) {
      plan.push({
        url: resolveManifestUrl(pendingUpdate.channel, pendingUpdate.openclawManifest.archive.url),
        targetPath: resolveSafeRelativePath(stagingDir, pendingUpdate.openclawManifest.archive.url),
        expectedSha256: pendingUpdate.openclawManifest.archive.sha256,
        size: pendingUpdate.openclawManifest.archive.size,
      });
    }

    return plan;
  }

  private async prepareDownloadStagingDir(version: string): Promise<string> {
    await mkdir(this.stagingRootDir, { recursive: true });

    const stagingDirName = this.createStagingDirName(version);
    const stagingDir = resolveSafeRelativePath(this.stagingRootDir, stagingDirName);

    await mkdir(stagingDir, { recursive: true });
    this.activeStagingDir = stagingDir;
    void this.cleanupObsoleteStagingEntries(stagingDir);
    return stagingDir;
  }

  private createStagingDirName(version: string): string {
    const safeVersion = version.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '') || 'update';
    return `${safeVersion}-${process.pid}-${randomUUID()}`;
  }

  private async cleanupObsoleteStagingEntries(activeStagingDir: string): Promise<void> {
    try {
      const activeEntryName = basename(activeStagingDir);
      const entries = await readdir(this.stagingRootDir, { withFileTypes: true });

      for (const entry of entries) {
        if (entry.name === activeEntryName) {
          continue;
        }

        const entryPath = resolveSafeRelativePath(this.stagingRootDir, entry.name);

        try {
          await rm(entryPath, { recursive: true, force: true });
        } catch (error) {
          const normalizedError = error as NodeJS.ErrnoException;
          logger.warn(
            `[PortableUpdater] leaving stale staging entry ${entryPath}: ${normalizedError.message || String(error)}`,
          );
        }
      }
    } catch (error) {
      logger.warn(`[PortableUpdater] failed to clean stale staging entries: ${String(error)}`);
    }
  }

  private async downloadPlanItem(
    item: DownloadPlanItem,
    startedAt: number,
    totalBytes: number,
    onChunk: (delta: number) => void,
  ): Promise<void> {
    await mkdir(dirname(item.targetPath), { recursive: true });

    const response = await proxyAwareFetch(item.url, {
      cache: 'no-store',
      headers: {
        'cache-control': 'no-cache',
        pragma: 'no-cache',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to download ${item.url}: ${response.status} ${response.statusText}`);
    }

    if (!response.body) {
      throw new Error(`Download response had no body: ${item.url}`);
    }

    const { stream: writeStream, restore: restoreWriteStreamAccess } = createWriteStreamArchiveAware(item.targetPath);
    const hash = createHash('sha256');
    const readable = Readable.fromWeb(response.body as globalThis.ReadableStream<Uint8Array>);
    let restoredWriteStreamAccess = false;

    const finalizeWriteStreamAccess = () => {
      if (restoredWriteStreamAccess) {
        return;
      }

      restoredWriteStreamAccess = true;
      restoreWriteStreamAccess();
    };

    try {
      for await (const chunk of readable) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buffer);
        onChunk(buffer.length);

        await new Promise<void>((resolvePromise, reject) => {
          writeStream.write(buffer, (error) => {
            if (error) {
              reject(error);
            } else {
              resolvePromise();
            }
          });
        });
      }

      await new Promise<void>((resolvePromise, reject) => {
        writeStream.end((error?: Error | null) => {
          if (error) {
            reject(error);
          } else {
            resolvePromise();
          }
        });
      });
      finalizeWriteStreamAccess();
    } catch (error) {
      writeStream.destroy();
      finalizeWriteStreamAccess();
      await removeFileArchiveAware(item.targetPath);
      throw error;
    }

    const digest = hash.digest('hex');
    if (digest.toLowerCase() !== item.expectedSha256.toLowerCase()) {
      await removeFileArchiveAware(item.targetPath);
      throw new Error(`Checksum mismatch for ${item.url}`);
    }

    const downloadedSize = await statFileSize(item.targetPath);
    if (item.size > 0 && downloadedSize !== item.size) {
      await removeFileArchiveAware(item.targetPath);
      throw new Error(`Size mismatch for ${item.url}: expected ${item.size}, got ${downloadedSize}`);
    }

    const progress = this.status.progress;
    if (progress) {
      this.updateStatus({
        status: 'downloading',
        info: this.status.info,
        progress: createProgressInfo(totalBytes, progress.transferred, 0, startedAt),
        error: undefined,
      });
    }
  }

  private async restoreStagedUpdate(targetUpdateId?: string): Promise<void> {
    const state = targetUpdateId
      ? await readPortableUpdateState(join(this.stagingRootDir, targetUpdateId, 'update-state.json'))
      : await findLatestPortableUpdateState(this.stagingRootDir);
    if (!state) {
      return;
    }

    const recovery = await recoverPortableUpdateState(state);
    if (!recovery.state) {
      return;
    }

    let resolvedState = recovery.state;
    if (!this.isUpdaterStartupMode()) {
      await dismissPortableUpdateState(resolvedState);
      return;
    }

    const cancelledBeforeCommit = (
      !resolvedState.hasCommittedSwitch
      && (
        resolvedState.phase === 'cancelled'
        || resolvedState.cancelRequested
        || resolvedState.error === 'Portable update cancelled'
      )
    );
    if (
      !cancelledBeforeCommit
      && !this.isUpdaterStartupMode()
      && !['downloaded', 'failed', 'cancelled', 'completed'].includes(resolvedState.phase)
    ) {
      resolvedState = {
        ...resolvedState,
        phase: 'failed',
        error: resolvedState.error ?? 'Portable update did not finish in updater mode',
      };
      await writePortableUpdateState(resolvedState);
    }

    if (cancelledBeforeCommit && resolvedState.phase !== 'cancelled') {
      resolvedState = {
        ...resolvedState,
        phase: 'cancelled',
        error: 'Portable update cancelled',
      };
      await writePortableUpdateState(resolvedState);
    }

    if (resolvedState.phase === 'completed') {
      await dismissPortableUpdateState(resolvedState);
      return;
    }

    this.stagedRecoveryState = resolvedState;
    this.activeStateFile = resolvedState.paths.stateFile;
    this.activeStagingDir = resolvedState.paths.stagingDir;
    this.startStatePolling();

    const resumable = resolvedState.phase === 'downloaded'
      ? true
      : (this.isUpdaterStartupMode() ? recovery.resumeAvailable : false);
    const status: UpdateStatus['status'] =
      resolvedState.phase === 'failed'
        ? 'error'
        : 'downloaded';
    const resumeDetected = resolvedState.phase === 'downloaded'
      ? true
      : (this.isUpdaterStartupMode() ? resumable : false);

    this.updateStatus({
      status,
      error: resolvedState.error ?? undefined,
      installPhase: resolvedState.phase,
      stepLabel: resolvedState.phase,
      stepPercent: resolvedState.phase === 'downloaded' ? 100 : (resumable ? 100 : 0),
      overallPercent: resolvedState.phase === 'downloaded' ? 100 : (resumable ? 100 : 0),
      cancellable: this.isUpdaterStartupMode() ? resumable : false,
      updateId: resolvedState.updateId,
      resumeDetected,
    });
  }

  private async updatePersistedState(
    updater: (state: PortableUpdateState) => PortableUpdateState,
  ): Promise<PortableUpdateState> {
    const stateFile = this.activeStateFile;
    if (!stateFile) {
      throw new Error('Portable update state file is not initialized');
    }
    const current = await readPortableUpdateState(stateFile);
    if (!current) {
      throw new Error(`Portable update state missing: ${stateFile}`);
    }
    const next = updater(current);
    await writePortableUpdateState(next);
    this.stagedRecoveryState = next;
    return next;
  }

  private async setPersistedInstallPhase(phase: PortableUpdateState['phase']): Promise<void> {
    await this.updatePersistedState((state) => ({
      ...state,
      phase,
      hasCommittedSwitch: state.committed.clawx || state.committed.openclaw,
      error: phase === 'failed' ? state.error : null,
    }));
  }

  private getRequiredClawXManifestFiles(clawxManifest: ClawXManifest): ClawXManifest['files'] {
    const files = clawxManifest.files.filter((file) => CLAWX_COMMIT_TARGETS.includes(file.path as (typeof CLAWX_COMMIT_TARGETS)[number]));
    const missingTargets = CLAWX_COMMIT_TARGETS.filter((targetPath) => !files.some((file) => file.path === targetPath));
    if (missingTargets.length > 0) {
      throw new Error(`Portable ClawX manifest missing required commit files: ${missingTargets.join(', ')}`);
    }
    return files;
  }

  private buildClawXFileMappings(clawxManifest: ClawXManifest): PortableFileMapping[] {
    return this.getRequiredClawXManifestFiles(clawxManifest).map((file) => ({
      stagingRelPath: file.url,
      targetRelPath: file.path,
      expectedSha256: file.sha256,
    }));
  }

  private async resolveInstallFileMappings(options: {
    pendingUpdate: PendingPortableUpdate | null;
    persistedState: PortableUpdateState;
    stagingDir: string;
  }): Promise<PortableFileMapping[]> {
    const { pendingUpdate, persistedState, stagingDir } = options;

    if (pendingUpdate?.hasClawxUpdate && pendingUpdate.clawxManifest) {
      return this.buildClawXFileMappings(pendingUpdate.clawxManifest);
    }

    if (persistedState.commit?.clawx && persistedState.commit.clawx.length > 0) {
      return persistedState.commit.clawx.map((mapping) => ({
        stagingRelPath: mapping.stagingRelPath,
        targetRelPath: mapping.targetRelPath,
        expectedSha256: mapping.expectedSha256,
      }));
    }

    return await this.deriveFileMappingsFromStagingDir(stagingDir);
  }

  private async deriveFileMappingsFromStagingDir(stagingDir: string): Promise<PortableFileMapping[]> {
    const mappings: PortableFileMapping[] = [];
    const ignoredTopLevelEntries = new Set([
      'backups',
      'openclaw',
    ]);
    const ignoredFiles = new Set([
      'update-state.json',
      'apply-portable-update.bat',
      'apply-portable-update.ps1',
      'apply-portable-update.vbs',
    ]);

    const walk = async (dirPath: string, relativePrefix = ''): Promise<void> => {
      const entries = await readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        const nextRelative = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
        if (!relativePrefix && ignoredTopLevelEntries.has(entry.name)) {
          continue;
        }
        if (ignoredFiles.has(nextRelative)) {
          continue;
        }
        const nextPath = join(dirPath, entry.name);
        if (entry.isDirectory()) {
          await walk(nextPath, nextRelative);
          continue;
        }
        mappings.push({
          stagingRelPath: nextRelative,
          targetRelPath: nextRelative.startsWith('u-claw/') ? nextRelative.slice('u-claw/'.length) : nextRelative,
        });
      }
    };

    await walk(stagingDir);
    return mappings;
  }

  private startAutoInstallCountdown(): void {
    this.clearAutoInstallTimer();
    this.autoInstallCountdown = PortableUpdater.AUTO_INSTALL_DELAY_SECONDS;
    this.sendAutoInstallCountdown({ seconds: this.autoInstallCountdown });

    this.autoInstallTimer = setInterval(() => {
      this.autoInstallCountdown -= 1;
      this.sendAutoInstallCountdown({ seconds: this.autoInstallCountdown });

      if (this.autoInstallCountdown <= 0) {
        this.clearAutoInstallTimer();
        void this.quitAndInstall().catch((error: Error) => {
          this.updateStatus({ status: 'error', error: error.message || String(error) });
          this.emit('error', error);
        });
      }
    }, 1000);
  }

  private clearAutoInstallTimer(): void {
    if (this.autoInstallTimer) {
      clearInterval(this.autoInstallTimer);
      this.autoInstallTimer = null;
    }
  }

  private isAutoDownloadEnabled(): boolean {
    return this.autoDownload;
  }

  private buildUpdaterRelaunchArgs(updateId: string): string[] {
    const filteredArgs = process.argv.slice(1).filter((arg) => (
      !arg.startsWith('--startupMode=')
      && !arg.startsWith('--updateId=')
    ));
    return [
      ...filteredArgs,
      '--startupMode=updater',
      `--updateId=${updateId}`,
    ];
  }

  private startStatePolling(): void {
    if (this.statePollTimer || !this.activeStateFile) {
      return;
    }

    this.statePollTimer = setInterval(() => {
      void this.refreshStatusFromStateFile();
    }, 750);
    void this.refreshStatusFromStateFile();
  }

  private stopStatePolling(): void {
    if (!this.statePollTimer) {
      return;
    }
    clearInterval(this.statePollTimer);
    this.statePollTimer = null;
  }

  private async refreshStatusFromStateFile(): Promise<void> {
    const stateFile = this.activeStateFile;
    if (!stateFile) {
      return;
    }

    const state = await readPortableUpdateState(stateFile);
    if (!state) {
      return;
    }

    this.stagedRecoveryState = state;

    const mapped = this.mapPersistedStateToStatus(state);
    const changed = JSON.stringify({
      status: this.status.status,
      error: this.status.error,
      installPhase: this.status.installPhase,
      stepLabel: this.status.stepLabel,
      stepPercent: this.status.stepPercent,
      overallPercent: this.status.overallPercent,
      cancellable: this.status.cancellable,
      updateId: this.status.updateId,
      resumeDetected: this.status.resumeDetected,
    }) !== JSON.stringify({
      status: mapped.status,
      error: mapped.error,
      installPhase: mapped.installPhase,
      stepLabel: mapped.stepLabel,
      stepPercent: mapped.stepPercent,
      overallPercent: mapped.overallPercent,
      cancellable: mapped.cancellable,
      updateId: mapped.updateId,
      resumeDetected: mapped.resumeDetected,
    });

    if (changed) {
      this.updateStatus(mapped);
    }

    if (state.phase === 'completed' || state.phase === 'failed' || state.phase === 'cancelled') {
      this.stopStatePolling();
    }
  }

  private mapPersistedStateToStatus(state: PortableUpdateState): Partial<UpdateStatus> {
    const isCancelledBeforeCommit = state.cancelRequested
      && !state.hasCommittedSwitch
      && !['completed', 'failed', 'cancelled'].includes(state.phase);
    const isSameActivePhase = this.status.installPhase === state.phase
      && !['idle', 'downloaded', 'completed', 'cancelled', 'failed'].includes(state.phase);

    const overallPercentByPhase: Record<PortableUpdateState['phase'], number> = {
      idle: 0,
      downloaded: 100,
      preparing: 5,
      'extracting-openclaw': 40,
      'verifying-openclaw': 65,
      'waiting-for-exit': 80,
      'applying-clawx-files': 86,
      'clawx-backed-up': 88,
      'clawx-switched': 90,
      'clawx-verified': 92,
      'openclaw-switched': 95,
      'switching-version': 92,
      cleanup: 97,
      relaunching: 99,
      completed: 100,
      cancelled: 0,
      failed: this.status.overallPercent ?? 0,
    };

    const terminalStatus: UpdateStatus['status'] =
      isCancelledBeforeCommit
        ? 'downloaded'
        : state.phase === 'failed'
        ? 'error'
        : state.phase === 'completed' || state.phase === 'cancelled'
          ? 'downloaded'
          : 'downloaded';

    const cancellable = !isCancelledBeforeCommit
      && !state.hasCommittedSwitch
      && !['clawx-switched', 'clawx-verified', 'openclaw-switched', 'switching-version', 'cleanup', 'relaunching', 'completed', 'cancelled', 'failed'].includes(state.phase);
    const resumeDetected = this.status.resumeDetected;

    return {
      status: terminalStatus,
      error: state.error ?? undefined,
      installPhase: isCancelledBeforeCommit ? 'cancelled' : state.phase,
      stepLabel: isCancelledBeforeCommit ? 'cancelled' : state.phase,
      stepPercent: isCancelledBeforeCommit
        ? 0
        : state.phase === 'completed'
          ? 100
          : state.phase === 'failed'
            ? 0
            : isSameActivePhase
              ? this.status.stepPercent ?? 100
              : this.status.stepPercent ?? 100,
      overallPercent: isCancelledBeforeCommit
        ? 0
        : isSameActivePhase
          ? this.status.overallPercent ?? overallPercentByPhase[state.phase]
          : overallPercentByPhase[state.phase],
      cancellable,
      updateId: state.updateId,
      resumeDetected,
    };
  }

}
