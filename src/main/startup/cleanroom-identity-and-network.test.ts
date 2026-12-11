import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getPlatformUserDataPath } from '../../cli/runtime/profile/metadata'
import { resolveLaunchUserDataPath } from '../../cli/runtime/profile/launch-user-data-path'
import { parsePluginInstallLink } from '../../shared/plugins/catalog/plugin-install-link'
import { LOCAL_BUILD_COMPATIBILITY_CONTRACT } from '../../shared/remote-runtime/orcad-distribution/local-build-compatibility-contract'
import { encodePairingOffer, parsePairingCode } from '../../shared/remote-runtime/pairing/pairing'
import {
  macCoordinationRoot,
  SERVE_LAUNCHD_LABEL_PREFIX
} from '../../shared/remote-runtime/serve-supervisor/serve-bundle-coordination'
import { getOrcaUserDataPath } from '../codex/configuration/homes/codex-home-paths'
import { resolveUserDataPath } from '../orcad/host-runtime/orcad-app-paths'
import { DeepLinkState } from './deep-link-state'
import { isRoutedOrcaDeepLink } from './open-routing/orca-deep-link-url'
import {
  DEEPJOINT_ORCA_PROTOCOL_SCHEME,
  registerOrcaProtocolClient
} from './open-routing/orca-protocol-registration'
import { getDevInstanceIdentity } from './profile-startup/dev-instance-identity'
import { shouldExposeRuntimeNetworkByDefault } from './runtime-startup/runtime-network-exposure-policy'

describe('A-02 & A-08 cleanroom app identity, userData isolation, and network bind guard', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('A-02: never exposes 0.0.0.0 merely because ORCA_E2E_USER_DATA_DIR is set in packaged or non-e2e builds', () => {
    const envWithE2EDir = { ORCA_E2E_USER_DATA_DIR: '/tmp/fake-e2e' }

    expect(
      shouldExposeRuntimeNetworkByDefault({
        serveOptions: null,
        isPackaged: true,
        mode: 'production',
        env: envWithE2EDir
      })
    ).toBe(false)

    expect(
      shouldExposeRuntimeNetworkByDefault({
        serveOptions: null,
        isPackaged: true,
        mode: 'e2e',
        env: { ...envWithE2EDir, ORCA_E2E_EXPOSE_NETWORK: '1' }
      })
    ).toBe(false)

    expect(
      shouldExposeRuntimeNetworkByDefault({
        serveOptions: null,
        isPackaged: false,
        mode: 'development',
        env: envWithE2EDir
      })
    ).toBe(false)

    expect(
      shouldExposeRuntimeNetworkByDefault({
        serveOptions: null,
        isPackaged: false,
        mode: 'e2e',
        env: envWithE2EDir
      })
    ).toBe(true)

    expect(
      shouldExposeRuntimeNetworkByDefault({
        serveOptions: {
          json: false,
          pairingAddress: null,
          noPairing: false,
          mobilePairing: false,
          grantDesktopControl: false,
          allowPublic: false,
          refusePublic: false,
          recipeJson: false,
          projectRoot: null
        },
        isPackaged: true,
        mode: 'production',
        env: {}
      })
    ).toBe(true)
  })

  it('A-08: isolates app identity, bundle ID, launchd prefix, and default userData/orcad paths from upstream Orca', () => {
    const prodIdentity = getDevInstanceIdentity(false, {})
    expect(prodIdentity.name).toBe('DeepJoint Orca')
    expect(prodIdentity.appName).toBe('DeepJoint Orca')
    expect(prodIdentity.appUserModelId).toBe('com.deepjoint.orca')

    const devIdentity = getDevInstanceIdentity(true, { ORCA_DEV_BRANCH: 'feat/p0' })
    expect(devIdentity.appName).toBe('DeepJoint Orca Dev')
    expect(devIdentity.appUserModelId).toMatch(/^com\.deepjoint\.orca\.dev\./)

    expect(LOCAL_BUILD_COMPATIBILITY_CONTRACT.appId).toBe('com.deepjoint.orca')
    expect(SERVE_LAUNCHD_LABEL_PREFIX).toBe('com.deepjoint.orca.serve')
    expect(macCoordinationRoot('/Users/alice')).toBe(
      join('/Users/alice', 'Library', 'Application Support', 'deepjoint-orca')
    )

    expect(getPlatformUserDataPath('darwin', '/Users/alice')).toBe(
      join('/Users/alice', 'Library', 'Application Support', 'deepjoint-orca')
    )
    expect(getPlatformUserDataPath('linux', '/home/alice')).toBe(
      join('/home/alice', '.config', 'deepjoint-orca')
    )

    const devLaunchPath = resolveLaunchUserDataPath({
      ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT: '1'
    })
    expect(devLaunchPath.endsWith('deepjoint-orca-dev')).toBe(true)

    vi.stubEnv('ORCA_USER_DATA_PATH', '')
    expect(getOrcaUserDataPath().endsWith('deepjoint-orca')).toBe(true)

    vi.stubEnv('ORCA_USER_DATA', '')
    vi.stubEnv('XDG_DATA_HOME', '')
    expect(resolveUserDataPath().endsWith('.deepjoint-orca')).toBe(true)

    vi.stubEnv('XDG_DATA_HOME', '/tmp/xdg-data')
    expect(resolveUserDataPath()).toBe(join('/tmp/xdg-data', 'DeepJointOrca'))
  })

  it('A-08: registers deepjoint-orca:// protocol and routes deepjoint-orca:// deep links alongside orca://', () => {
    expect(DEEPJOINT_ORCA_PROTOCOL_SCHEME).toBe('deepjoint-orca')
    const isDefaultProtocolClient = vi.fn(() => false)
    const setAsDefaultProtocolClient = vi.fn(() => true)

    expect(
      registerOrcaProtocolClient(
        {
          isPackaged: true,
          isDefaultProtocolClient,
          setAsDefaultProtocolClient
        },
        { platform: 'win32', desktopLaunch: true }
      )
    ).toBe(true)
    expect(isDefaultProtocolClient).toHaveBeenCalledWith('deepjoint-orca')
    expect(setAsDefaultProtocolClient).toHaveBeenCalledWith('deepjoint-orca')

    expect(isRoutedOrcaDeepLink('deepjoint-orca://skills/share/abc_123')).toBe(true)
    expect(isRoutedOrcaDeepLink('deepjoint-orca://plugins/acme.demo?catalog=official')).toBe(true)

    const parsedPlugin = parsePluginInstallLink(
      'deepjoint-orca://plugins/acme.demo?catalog=official'
    )
    expect(parsedPlugin).toEqual({
      pluginKey: 'acme.demo',
      catalog: { kind: 'official' }
    })

    const state = new DeepLinkState()
    expect(state.accepts('deepjoint-orca://skills/share/share_xyz')).toBe(true)
    expect(state.capture(['deepjoint-orca://skills/share/share_xyz'])).toBe(true)
    expect(state.consumeSkillShare()).toBe('share_xyz')

    const upstreamPairingUrl = encodePairingOffer({
      v: 2,
      endpoint: 'ws://127.0.0.1:6768/ws',
      deviceToken: 'token_1234567890abcdef',
      publicKeyB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
    })
    const deepjointPairingUrl = upstreamPairingUrl.replace(/^orca:\/\//, 'deepjoint-orca://')
    expect(parsePairingCode(deepjointPairingUrl)).toEqual(parsePairingCode(upstreamPairingUrl))
  })
})
