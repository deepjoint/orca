import type { AppUpdater } from 'electron-updater'
import { WINDOWS_ARM64_UPDATE_CHANNEL } from '../../shared/updater/release-channel'
import { isWindowsArm64 } from '../windows-arm64'
import { createUpdaterDiagnosticLogger } from './linux-package/linux-package-install-diagnostic'
import type { UpdateInstallMode } from './lifecycle/updater-state'

type GenericUpdateFeedOptions = {
  provider: 'generic'
  url: string
  channel?: string
  useMultipleRangeRequest: false
}

export function resolveConfiguredUpdateFeedUrl(customFeedUrl?: string | null): string | null {
  if (customFeedUrl !== undefined) {
    return customFeedUrl?.trim() || null
  }
  return process.env.ORCA_CUSTOM_UPDATE_FEED_URL?.trim() || null
}

/** electron-updater reads `latest.yml` on every Windows arch; native ARM64 must read its own manifest. */
export function getGenericUpdateFeedOptions(url: string): GenericUpdateFeedOptions {
  return {
    provider: 'generic',
    url,
    // GitHub's release CDN rejects multipart ranges with 501, forcing a full download instead of a differential one.
    useMultipleRangeRequest: false,
    ...(isWindowsArm64() && { channel: WINDOWS_ARM64_UPDATE_CHANNEL })
  }
}

export function configureAutoUpdaterDefaults(
  autoUpdater: AppUpdater,
  options: {
    isReleaseSource: boolean
    updateInstallMode: UpdateInstallMode
    configuredFeedUrl: string | null
    installDirectory?: string | null
  }
): void {
  autoUpdater.autoDownload = false
  if (options.isReleaseSource) {
    autoUpdater.allowDowngrade = false
    autoUpdater.disableDifferentialDownload = false
  }
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.autoRunAppAfterInstall = options.updateInstallMode === 'interactive'
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: electron-updater accepts our structured diagnostic logger adapter.
  autoUpdater.logger = createUpdaterDiagnosticLogger() as never
  if (options.installDirectory) {
    Object.assign(autoUpdater, { installDirectory: options.installDirectory })
  }
  // Security: never re-add a verifyUpdateCodeSignature override — a no-op disables electron-updater's built-in Authenticode check.
  if (options.isReleaseSource && options.configuredFeedUrl) {
    autoUpdater.setFeedURL(getGenericUpdateFeedOptions(options.configuredFeedUrl))
  }
}

export async function pinCleanroomReleaseFeed(options: {
  configuredFeedUrl: string | null
  isActiveAttempt: () => boolean
  setFeedUrl: (feed: GenericUpdateFeedOptions) => void
  onResetPreflightState: () => void
}): Promise<'ready' | 'not-available' | 'upstream'> {
  if (options.configuredFeedUrl) {
    options.onResetPreflightState()
    await Promise.resolve()
    if (!options.isActiveAttempt()) {
      return 'not-available'
    }
    options.setFeedUrl(getGenericUpdateFeedOptions(options.configuredFeedUrl))
    return 'ready'
  }
  if (process.env.ORCA_ALLOW_UPSTREAM_RELEASE_BUILDS !== '1') {
    options.onResetPreflightState()
    return 'not-available'
  }
  return 'upstream'
}
