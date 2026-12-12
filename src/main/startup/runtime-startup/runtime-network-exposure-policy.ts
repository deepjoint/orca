import type { ServeOptions } from '../serve-launch/serve-options'

export function shouldExposeRuntimeNetworkByDefault(options: {
  serveOptions: ServeOptions | null
  isPackaged: boolean
  mode?: string
  env?: NodeJS.ProcessEnv
}): boolean {
  if (options.serveOptions) {
    return true
  }
  const env = options.env ?? process.env
  // Never bind 0.0.0.0 in packaged or non-e2e desktop builds merely because ORCA_E2E_USER_DATA_DIR is set.
  if (options.isPackaged || !env.ORCA_E2E_USER_DATA_DIR) {
    return false
  }
  if (env.ORCA_E2E_EXPOSE_NETWORK === '0') {
    return false
  }
  return options.mode === 'e2e' || env.ORCA_E2E_EXPOSE_NETWORK === '1'
}
