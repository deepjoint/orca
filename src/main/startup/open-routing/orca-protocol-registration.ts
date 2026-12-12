import type { App } from 'electron'

export const DEEPJOINT_ORCA_PROTOCOL_SCHEME = 'deepjoint-orca'

/**
 * Registers `deepjoint-orca://` with Windows, which NSIS installs leave unregistered; macOS reads
 * it from Info.plist and Linux packages from the desktop entry. Only packaged desktop launches
 * register, so dev, test and serve runs never take over the machine's handler or upstream `orca://`.
 */
export function registerOrcaProtocolClient(
  app: Pick<App, 'isPackaged' | 'isDefaultProtocolClient' | 'setAsDefaultProtocolClient'>,
  options: { platform: NodeJS.Platform; desktopLaunch: boolean }
): boolean {
  if (options.platform !== 'win32' || !app.isPackaged || !options.desktopLaunch) {
    return false
  }
  if (app.isDefaultProtocolClient(DEEPJOINT_ORCA_PROTOCOL_SCHEME)) {
    return false
  }
  try {
    return app.setAsDefaultProtocolClient(DEEPJOINT_ORCA_PROTOCOL_SCHEME)
  } catch (error) {
    console.warn('[protocol] Failed to register deepjoint-orca:// links:', error)
    return false
  }
}
