import { app } from 'electron'
import type { BrowserWindow } from 'electron'
import type { ReleaseBuild, ReleaseChannel } from '../../../shared/updater/release-channel'
import type { AutomaticUpdateMode } from '../../../shared/updater/automatic-update-mode'
import type { ReleaseBuildListOptions } from '../releases/updater-release-build-cache'
import {
  managesUpdates,
  requiredMinimumVersion,
  sameTeamUpdatePolicy,
  type TeamUpdatePolicy
} from '../releases/updater-release-policy'
import type {
  LinuxPackageInstallInstructions,
  UpdateCheckOptions,
  UpdateStatus
} from '../../../shared/updater/update-status-types'
import type {
  RemoteServerUpdateInstallOptions,
  RemoteServerUpdateInstallResult,
  RemoteServerUpdaterSnapshot,
  RemoteServerUpdateSupport
} from '../../../shared/remote-runtime/host-catalog/remote-server-update'
import { getLinuxPackageType } from '../linux-package/linux-update-package-type'
import { registerAutoUpdaterHandlers } from '../updater-events'
import { getServeUpdateHandoffFailure } from '../serve-update-handoff'
import { recordUpdaterLifecycle } from '../updater-lifecycle-diagnostics'
import { UpdaterDownloadInstall } from './updater-download-install'
import type { TeamRestartOptions } from './updater-required-restart'
import { sameTeamUpdateRestartScope } from './team-update-restart-record'
import { configureMacShipItScheduling } from '../mac-install/macos-shipit-scheduling'
import { handleElectronUpdaterProxyLogin } from './electron-updater-proxy-session'
import { resolveWindowsUpdateInstallDirectory } from './windows-update-install-directory'
import type {
  PreQuitCleanupFailureMode,
  UpdateInstallMode,
  UpdateInstallTrigger
} from './updater-state'
import {
  configureAutoUpdaterDefaults,
  resolveConfiguredUpdateFeedUrl
} from '../updater-generic-feed-options'

export type UpdaterSetupOptions = {
  getMainWindow?: () => BrowserWindow | null
  getLastUpdateCheckAt?: () => number | null
  onBeforeQuit?: () => void | Promise<void>
  setLastUpdateCheckAt?: (timestamp: number) => void
  getPendingUpdateNudgeId?: () => string | null
  getDismissedUpdateNudgeId?: () => string | null
  setPendingUpdateNudgeId?: (id: string | null) => void
  setDismissedUpdateNudgeId?: (id: string | null) => void
  getReleaseChannelOverride?: () => ReleaseChannel | null
  getTeamUpdatePolicy?: () => TeamUpdatePolicy | undefined
  onTeamUpdatePolicyChanged?: (listener: () => void) => void
  teamRestart?: TeamRestartOptions
  getUpdateDelayDays?: () => number
  getAutomaticUpdateMode?: () => AutomaticUpdateMode
  getAutomaticUpdates?: () => boolean
  installMode?: UpdateInstallMode
  onBeforeQuitFailure?: PreQuitCleanupFailureMode
  /** Explicit generic update feed URL; omit/null to disable remote auto-update checks against upstream. */
  customFeedUrl?: string | null
}

export class UpdaterSetup extends UpdaterDownloadInstall {
  private configuredFeedUrl: string | null = null

  private canRunRemoteUpdateChecks(): boolean {
    return this.configuredFeedUrl !== null || this.activeUpdateSource === 'local'
  }

  checkForUpdates(): void {
    if (this.canRunRemoteUpdateChecks()) {
      this.checkForUpdatesInBackground()
    }
  }

  override checkForUpdatesFromMenu(options?: UpdateCheckOptions): void {
    if (!this.canRunRemoteUpdateChecks() && !options?.localBuild) {
      this.sendStatus({ state: 'not-available', userInitiated: true })
      return
    }
    super.checkForUpdatesFromMenu(options)
  }

  applyAutomaticUpdatesSetting(): void {
    if (!this.areBackgroundUpdateChecksEnabled()) {
      this.clearAutomaticUpdateTimers()
      this.cancelInFlightBackgroundUpdateCheck()
      return
    }
    if (this.autoUpdaterInitialized) {
      this.armAutomaticUpdateSchedules()
    }
    if (!this.isAutomaticDownloadAndInstallEnabled()) {
      return
    }
    if (this.currentStatus.state === 'downloaded' && !this.currentStatus.installing) {
      this.publishDownloadStatus(this.currentStatus)
    } else {
      this.downloadAvailableUpdateAutomatically()
    }
  }

  override quitAndInstall(
    trigger: UpdateInstallTrigger,
    isCurrentTeamRestart?: () => boolean
  ): void {
    super.quitAndInstall(trigger, isCurrentTeamRestart)
  }
  override downloadUpdate(automatic = false): void {
    super.downloadUpdate(automatic)
  }
  override isQuittingForUpdate(): boolean {
    return super.isQuittingForUpdate()
  }
  override getUpdateStatus(): UpdateStatus {
    return super.getUpdateStatus()
  }
  override getRemoteServerUpdateSupport(): RemoteServerUpdateSupport {
    return super.getRemoteServerUpdateSupport()
  }
  override getRemoteServerUpdaterSnapshot(runtimeId: string): RemoteServerUpdaterSnapshot {
    return super.getRemoteServerUpdaterSnapshot(runtimeId)
  }
  override checkForRemoteServerUpdate(
    runtimeId: string,
    options?: UpdateCheckOptions
  ): RemoteServerUpdaterSnapshot {
    return super.checkForRemoteServerUpdate(runtimeId, options)
  }
  override downloadRemoteServerUpdate(runtimeId: string): RemoteServerUpdaterSnapshot {
    return super.downloadRemoteServerUpdate(runtimeId)
  }
  override installRemoteServerUpdate(
    runtimeId: string,
    options?: RemoteServerUpdateInstallOptions
  ): RemoteServerUpdateInstallResult {
    return super.installRemoteServerUpdate(runtimeId, options)
  }
  override resolveUpdateInstallMode(isServeMode: boolean): UpdateInstallMode {
    return super.resolveUpdateInstallMode(isServeMode)
  }
  override getLinuxPackageInstallInstructions(): Promise<LinuxPackageInstallInstructions> {
    return super.getLinuxPackageInstallInstructions()
  }
  override showLinuxPackage(): Promise<void> {
    return super.showLinuxPackage()
  }
  override listAvailableReleaseBuilds(
    channel: ReleaseChannel,
    options?: ReleaseBuildListOptions
  ): Promise<ReleaseBuild[]> {
    return super.listAvailableReleaseBuilds(channel, options)
  }
  override dismissNudge(): void {
    super.dismissNudge()
  }
  override dismissAvailableUpdate(): void {
    super.dismissAvailableUpdate()
  }

  setupAutoUpdater(mainWindow: BrowserWindow | null, opts?: UpdaterSetupOptions): void {
    // Keep direct-window callers compatible; desktop composition supplies the lifecycle getter.
    this.getMainWindow = opts?.getMainWindow ?? (mainWindow ? () => mainWindow : this.getMainWindow)
    this.onBeforeQuitCleanup = opts?.onBeforeQuit ?? null
    this.onBeforeQuitFailure = opts?.onBeforeQuitFailure ?? 'continue'
    this.persistLastUpdateCheckAt = opts?.setLastUpdateCheckAt ?? null
    this._getLastUpdateCheckAt = opts?.getLastUpdateCheckAt ?? null
    this._getPendingUpdateNudgeId = opts?.getPendingUpdateNudgeId ?? null
    this._getDismissedUpdateNudgeId = opts?.getDismissedUpdateNudgeId ?? null
    this._setPendingUpdateNudgeId = opts?.setPendingUpdateNudgeId ?? null
    this._setDismissedUpdateNudgeId = opts?.setDismissedUpdateNudgeId ?? null
    this.getReleaseChannelOverride = opts?.getReleaseChannelOverride ?? null
    this.getTeamUpdatePolicy = opts?.getTeamUpdatePolicy ?? null
    this.teamRestartOptions = opts?.teamRestart
    this.getUpdateDelayDays = opts?.getUpdateDelayDays ?? null
    this.getAutomaticUpdateMode = opts?.getAutomaticUpdateMode ?? null
    this.getAutomaticUpdates = opts?.getAutomaticUpdates ?? null
    this.updateInstallMode = opts?.installMode ?? 'interactive'
    this.lastInstallDeferralVersion = { download: null, install: null }

    const serveHandoffFailure = getServeUpdateHandoffFailure()
    if (serveHandoffFailure) {
      recordUpdaterLifecycle(
        'headless_serve_handoff_failed',
        { reason: serveHandoffFailure.reason },
        { level: 'warn', message: 'Supervised serve update did not complete' }
      )
      this.sendStatus({
        state: 'error',
        message: `The server update did not complete: ${serveHandoffFailure.reason}`,
        failurePhase: 'install',
        version: serveHandoffFailure.targetVersion,
        userInitiated: true
      })
    }

    if (!app.isPackaged) {
      return
    }

    this.configuredFeedUrl = resolveConfiguredUpdateFeedUrl(opts?.customFeedUrl)
    if (!this.configuredFeedUrl && this.activeUpdateSource === 'release') {
      // Cleanroom builds never auto-update from upstream github.com/stablyai/orca.
      this.clearAutomaticUpdateTimers()
      this.cancelInFlightBackgroundUpdateCheck()
      return
    }

    const autoUpdater = this.getAutoUpdater()
    configureMacShipItScheduling()
    this.implicitInstallOnQuit =
      this.updateInstallMode === 'interactive' && getLinuxPackageType() === 'non-root'
    configureAutoUpdaterDefaults(autoUpdater, {
      isReleaseSource: this.activeUpdateSource === 'release',
      updateInstallMode: this.updateInstallMode,
      configuredFeedUrl: this.configuredFeedUrl,
      installDirectory: resolveWindowsUpdateInstallDirectory(process.platform, process.execPath)
    })
    this.applyTeamPolicyBeforeQuit()
    if (this.autoUpdaterInitialized) {
      return
    }
    this.autoUpdaterInitialized = true
    autoUpdater.on('login', handleElectronUpdaterProxyLogin)

    let previousPolicy = this.getTeamUpdatePolicy?.()
    let previousScope = this.teamRestartOptions?.scope()
    opts?.onTeamUpdatePolicyChanged?.(() => {
      const next = this.getTeamUpdatePolicy?.()
      const nextScope = this.teamRestartOptions?.scope()
      const checkNeeded =
        (managesUpdates(previousPolicy) || managesUpdates(next)) &&
        (!sameTeamUpdatePolicy(previousPolicy, next) ||
          !sameTeamUpdateRestartScope(previousScope, nextScope))
      previousPolicy = next
      previousScope = nextScope
      if (!checkNeeded || this.invalidateTeamRestart()) {
        return
      }
      this.applyTeamPolicyUpdateChange(next)
    })

    registerAutoUpdaterHandlers({
      autoUpdater,
      clearBackgroundCheckLaunchPending: () => this.clearBackgroundCheckLaunchPending(),
      clearAvailableUpdateContext: () => this.clearAvailableUpdateContext(),
      consumeMissingManifestPrereleaseFallbackResult: () =>
        this.consumeMissingManifestPrereleaseFallbackResult(),
      getPublishingWindowLastGoodCheck: () => this.getPublishingWindowLastGoodCheck(),
      getMissingManifestPrereleaseFallbackUserInitiated: () =>
        this.getMissingManifestPrereleaseFallbackUserInitiated(),
      getCurrentStatus: () => this.currentStatus,
      getActiveUpdateCheckEventAttemptId: () => this.getActiveUpdateCheckEventAttemptId(),
      getKnownReleaseUrl: () => this.getKnownReleaseUrl(),
      getPendingInstallVersion: () => this.getPendingInstallVersion(),
      getUserInitiatedCheck: () => this.userInitiatedCheck,
      handleQuitAndInstallFailure: (error) => this.handleQuitAndInstallFailure(error),
      isQuitAndInstallHandoffActive: () => this.isQuitAndInstallHandoffActive(),
      hasInstallableDownloadedVersion: () => this.hasInstallableDownloadedVersion(),
      isLocalBuildCheck: () => this.activeUpdateSource === 'local',
      // Explicit pinned jumps may target versions older than the running build.
      isPinnedBuildCheck: () => this.isPinnedBuildActive,
      shouldHandleUpdaterErrorEvent: () => this.shouldHandleUpdaterErrorEvent(),
      clearUpdateAvailableEventPending: (attemptId) =>
        this.clearUpdateAvailableEventPending(attemptId),
      isActiveUpdateCheckAttempt: (attemptId) => this.isActiveUpdateCheckAttempt(attemptId),
      markUpdateCheckEventAttempt: () => this.markUpdateCheckEventAttempt(),
      markUpdateAvailableEventPending: (attemptId) =>
        this.markUpdateAvailableEventPending(attemptId),
      markMissingManifestPrereleaseFallbackChecking: () =>
        this.markMissingManifestPrereleaseFallbackChecking(),
      performQuitAndInstall: () => this.performRecordedInstall('manual'),
      commitStagedMacInstall: () => this.commitStagedMacInstall(),
      finishMacStaging: () => this.finishMacStaging(),
      failMacStaging: (error) => {
        this.finishMacStaging()
        this.failMacStaging(error)
      },
      isAwaitingMacStaging: () => this.isAwaitingMacStaging(),
      isMacStagingDeferredToInstall: () => this.isMacStagingDeferredToInstall(),
      shouldAcceptDownloadedUpdate: (version, obsolete) =>
        this.shouldAcceptDownloadedUpdate(version, obsolete),
      watchMacStaging: (version) => this.watchMacStaging(version),
      shouldDeferMacQuitForInstall: () => this.updateInstallMode === 'interactive',
      recordCompletedUpdateCheck: () => this.recordCompletedUpdateCheck(),
      restoreReleaseUpdateSource: () => this.restoreReleaseUpdateSource(),
      sendCheckFailureStatus: (message, userInitiated, source, sourceError) =>
        this.sendCheckFailureStatus(message, userInitiated, source, sourceError),
      sendErrorStatus: (message, userInitiated) => this.sendErrorStatus(message, userInitiated),
      sendStatus: (status) => this.publishDownloadStatus(status),
      publishUpdateOffer: (status, options) => this.publishUpdateOffer(status, options),
      scheduleAutomaticUpdateCheck: (delayMs) => this.scheduleAutomaticUpdateCheck(delayMs),
      shouldSuppressMissingManifestPrereleaseFallbackEvent: (message, error) =>
        this.shouldSuppressMissingManifestPrereleaseFallbackEvent(message, error),
      suppressMissingManifestPrereleaseFallbackPromiseFailure: (message) =>
        this.suppressMissingManifestPrereleaseFallbackPromiseFailure(message),
      setAvailableReleaseUrl: (releaseUrl) => {
        this.availableReleaseUrl = releaseUrl
      },
      setAvailableVersion: (version) => {
        this.availableVersion = version
      },
      setUserInitiatedCheck: (value) => {
        this.userInitiatedCheck = value
      }
    })

    this.startAutomaticUpdateMonitors({
      lastUpdateCheckAt: opts?.getLastUpdateCheckAt?.() ?? null,
      forceImmediate: Boolean(
        previousPolicy?.forceUpdates || requiredMinimumVersion(previousPolicy, app.getVersion())
      )
    })
  }
}
