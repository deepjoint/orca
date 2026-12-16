import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveLaunchUserDataPath } from './launch-user-data-path'
import { getPlatformUserDataPath } from './metadata'

describe('A-08 cleanroom CLI profile userData isolation', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('resolves isolated deepjoint-orca and deepjoint-orca-dev paths across platforms', () => {
    vi.stubEnv('XDG_CONFIG_HOME', '')
    expect(getPlatformUserDataPath('darwin', '/Users/alice')).toBe(
      join('/Users/alice', 'Library', 'Application Support', 'deepjoint-orca')
    )
    expect(getPlatformUserDataPath('linux', '/home/alice')).toBe(
      join('/home/alice', '.config', 'deepjoint-orca')
    )

    vi.stubEnv('XDG_CONFIG_HOME', '/tmp/custom-xdg')
    expect(getPlatformUserDataPath('linux', '/home/alice')).toBe(
      join('/tmp/custom-xdg', 'deepjoint-orca')
    )

    const devLaunchPath = resolveLaunchUserDataPath({
      ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT: '1'
    })
    expect(devLaunchPath.endsWith('deepjoint-orca-dev')).toBe(true)
  })
})
