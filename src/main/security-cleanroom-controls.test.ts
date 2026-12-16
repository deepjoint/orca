import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  netFetch,
  ghExecFileAsync,
  isSignInRequiredByManagedPolicy,
  getOrcaProfileListState,
  transferOrcaProfileProject
} = vi.hoisted(() => ({
  netFetch: vi.fn(),
  ghExecFileAsync: vi.fn(),
  isSignInRequiredByManagedPolicy: vi.fn(() => false),
  getOrcaProfileListState: vi.fn(),
  transferOrcaProfileProject: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => join(tmpdir(), name),
    isPackaged: true,
    getVersion: () => '1.4.214'
  },
  BrowserWindow: Object.assign(vi.fn(), {
    getAllWindows: () => [],
    fromWebContents: () => null
  }),
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn(), removeAllListeners: vi.fn() },
  net: { fetch: netFetch },
  session: { fromPartition: vi.fn() },
  webContents: { fromId: () => null }
}))

vi.mock('./git/command-runner/hosted-cli/gh-exec-file', () => ({
  ghExecFileAsync
}))

vi.mock('./orca-profiles/managed-policy/managed-policy-state', () => ({
  isSignInRequiredByManagedPolicy
}))

vi.mock('./orca-profiles/profile-index-store', () => ({
  createLocalOrcaProfile: vi.fn(),
  getOrcaProfileListState,
  setActiveOrcaProfile: vi.fn()
}))

vi.mock('./orca-profiles/project-transfer/profile-project-transfer', () => ({
  transferOrcaProfileProject
}))

import { isAgentStatusHooksEnabled } from '../shared/agent-hook-listener/configuration/agent-status-hooks-setting'
import { getDefaultPersistedState } from '../shared/orca-profiles/constants'
import { _resetSecretStoreForTests, setSecretStore } from '../shared/secure-storage/secret-store'
import { writeHooksJson } from './agent-hooks/installation/configuration/hooks-json-write'
import { readChromiumBrowserPasswords } from './browser-passwords/browser-password-chromium-import'
import {
  getEncryptionKey,
  getLinuxEncryptionKey,
  getMacEncryptionKey
} from './browser/cookies/sources/browser-cookie-key'
import { checkOrcaStarred, starOrca } from './github/client/fetch/orca-star'
import { registerExportHandlers } from './ipc/export'
import type { IpcHandleRegistrar } from './ipc/lazy-ipc-handle-group'
import { registerOrcaProfileActionHandlers } from './ipc/profiles/orca-profile-action-handlers'
import { setTrustedUIRendererWebContentsId } from './ipc/ui'
import {
  injectExportCspMeta,
  isAllowedPdfExportRequestUrl,
  PDF_EXPORT_CSP
} from './lib/html-to-pdf'
import type { OrcaAccountService } from './orca-profiles/orca-account-service'
import { LoadedCohortMigrationOperations } from './persistence/loading-store/profile-loading/loaded-cohort-migrations'
import type { Store } from './persistence/loading-store/store'
import type { StatsCollector } from './stats/collector'
import { PluginInstallStatsService } from './plugins/catalog/plugin-install-stats-service'
import { PluginKillListService } from './plugins/catalog/plugin-kill-list-service'
import { ReleaseAssetPolicyLiveUpdater } from './remote-policies/release-asset-policy-live-update'
import {
  AgentStateRulesLiveUpdater,
  agentStateRulesDownloadUrl
} from './runtime/agent-state-rules/agent-state-rules-live-update'
import { StarNagService } from './star-nag/service'
import { fetchNudge } from './updater/nudges/nudge-campaign'
import { fetchChangelog } from './updater/releases/updater-changelog'
import {
  _resetZcodePlanApiKeyCacheForTests,
  getZcodePlanApiKeyPath,
  readZcodePlanApiKey,
  saveZcodePlanApiKey
} from './zcode/zcode-plan-api-key-store'

describe('Stage 1 cleanroom security controls (A-03, A-04, A-11..A-15, A-18)', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'deepjoint-cleanroom-sec-'))
    netFetch.mockReset()
    ghExecFileAsync.mockReset()
    isSignInRequiredByManagedPolicy.mockReset().mockReturnValue(false)
    getOrcaProfileListState.mockReset()
    transferOrcaProfileProject.mockReset()
    setTrustedUIRendererWebContentsId(null)
    _resetZcodePlanApiKeyCacheForTests()
  })

  afterEach(() => {
    _resetSecretStoreForTests()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('A-03: enforces strict opt-in for agentStatusHooksEnabled and 0o600 permissions on newly created hook configs', () => {
    expect(isAgentStatusHooksEnabled(undefined)).toBe(false)
    expect(isAgentStatusHooksEnabled(null)).toBe(false)
    expect(isAgentStatusHooksEnabled({})).toBe(false)
    expect(isAgentStatusHooksEnabled({ agentStatusHooksEnabled: false })).toBe(false)
    expect(isAgentStatusHooksEnabled({ agentStatusHooksEnabled: true })).toBe(true)

    const configPath = join(tempDir, 'hooks.json')
    writeHooksJson(configPath, { hooks: {} })
    expect(existsSync(configPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600)
    }
  })

  it('A-04: disables host browser saved-password and OS Keychain/Keyring cookie decryption by default', async () => {
    const pwResult = await readChromiumBrowserPasswords({
      browserFamily: 'chrome',
      profileDirectory: 'Default'
    })
    expect(pwResult).toEqual({
      ok: false,
      reason: 'key-unavailable',
      message: 'Host browser saved-password import is disabled in DeepJoint Orca.'
    })

    expect(await getEncryptionKey('Chrome Safe Storage', 'Chrome')).toBeNull()
    expect(await getMacEncryptionKey('Chrome Safe Storage', 'Chrome')).toBeNull()
    expect(await getLinuxEncryptionKey('Chrome Safe Storage', 'Chrome')).toBeNull()
  })

  it('A-11: rejects untrusted export:html-to-pdf IPC senders and enforces restrictive CSP & file/network allowlist', async () => {
    type RegisteredHandler = Parameters<IpcHandleRegistrar['handle']>[1]
    const handlers = new Map<string, RegisteredHandler>()
    registerExportHandlers({
      handle: (channel, listener) => {
        handlers.set(channel, listener)
      }
    })
    const handler = handlers.get('export:html-to-pdf')!
    expect(handler).toBeTypeOf('function')

    setTrustedUIRendererWebContentsId(42)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: handler reads only event.sender identity fields before rejecting untrusted senders.
    const untrustedEvent = {
      sender: {
        id: 999,
        isDestroyed: () => false,
        getType: () => 'webview',
        getURL: () => 'https://untrusted.example'
      }
    } as unknown as Parameters<RegisteredHandler>[0]
    await expect(handler(untrustedEvent, { html: '<p>Hello</p>', title: 'Doc' })).rejects.toThrow(
      'untrusted_export_renderer'
    )

    const withCsp = injectExportCspMeta('<html><head><title>x</title></head><body>Hi</body></html>')
    expect(withCsp).toContain(PDF_EXPORT_CSP)
    expect(PDF_EXPORT_CSP).toContain("default-src 'none'")

    const allowedFileUrl = pathToFileURL(join(tempDir, 'orca-export-1.html')).href
    const otherFileUrl = pathToFileURL('/etc/passwd').href
    expect(isAllowedPdfExportRequestUrl(allowedFileUrl, allowedFileUrl)).toBe(true)
    expect(isAllowedPdfExportRequestUrl('data:image/png;base64,AAAA', allowedFileUrl)).toBe(true)
    expect(isAllowedPdfExportRequestUrl('about:blank', allowedFileUrl)).toBe(true)
    expect(isAllowedPdfExportRequestUrl(otherFileUrl, allowedFileUrl)).toBe(false)
    expect(isAllowedPdfExportRequestUrl('https://attacker.example/leak', allowedFileUrl)).toBe(
      false
    )
  })

  it('A-12: defaults fresh-install telemetry consent migration to optedIn: false', () => {
    const runtime = { loadNeedsSave: false }
    const migrator = new LoadedCohortMigrationOperations(runtime)
    const freshState = getDefaultPersistedState('/tmp/fake-home')
    const migrated = migrator.migrateTelemetry(freshState, false)
    expect(migrated.settings.telemetry?.optedIn).toBe(false)

    const preExistingState = getDefaultPersistedState('/tmp/fake-home')
    const migratedExisting = migrator.migrateTelemetry(preExistingState, true)
    expect(migratedExisting.settings.telemetry?.optedIn).toBeNull()
  })

  it('A-13: disables star-nag popups and never invokes gh api against stablyai/orca', async () => {
    expect(await checkOrcaStarred()).toBe(true)
    expect(await starOrca()).toBe(false)
    expect(ghExecFileAsync).not.toHaveBeenCalled()

    const onAgentStarted = vi.fn(() => () => {})
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: StarNagService cleanroom guard returns before touching Store methods.
    const storeStub = { getUI: () => ({}), updateUI: vi.fn() } as unknown as Store
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: StarNagService cleanroom guard returns before touching StatsCollector methods.
    const statsStub = {
      onAgentStarted,
      getTotalAgentsSpawned: () => 100
    } as unknown as StatsCollector
    const service = new StarNagService(storeStub, statsStub)
    service.start()
    expect(onAgentStarted).not.toHaveBeenCalled()
  })

  it('A-14: cuts silent background fetches to orca.dev and stablyai/orca across nudge, changelog, plugins, and live policies', async () => {
    expect(await fetchNudge()).toBeNull()
    expect(await fetchChangelog('1.5.0', '1.4.0')).toBeNull()
    expect(netFetch).not.toHaveBeenCalled()

    const globalFetch = vi.fn()
    vi.stubGlobal('fetch', globalFetch)

    const killList = new PluginKillListService({ pluginsDataDir: join(tempDir, 'plugins') })
    killList.syncPeriodicRefresh(true, 10)
    expect(await killList.refresh()).toEqual({
      version: 1,
      generatedAt: '1970-01-01T00:00:00Z',
      plugins: []
    })
    killList.dispose()

    const installStats = new PluginInstallStatsService({
      pluginsDataDir: join(tempDir, 'plugins'),
      isFetchAllowed: () => true
    })
    expect(await installStats.getInstallCounts()).toEqual({})
    await installStats.settled()
    expect(globalFetch).not.toHaveBeenCalled()

    expect(agentStateRulesDownloadUrl('stable')).toBeNull()
    const rulesFetch = vi.fn()
    const rulesUpdater = new AgentStateRulesLiveUpdater({
      userDataPath: tempDir,
      appVersion: '1.4.214',
      isPackaged: true,
      fetch: rulesFetch,
      readSettings: () => ({}),
      onActivated: () => {}
    })
    await rulesUpdater.start()
    rulesUpdater.stop()
    expect(rulesFetch).not.toHaveBeenCalled()

    const policyFetch = vi.fn()
    const policyUpdater = new ReleaseAssetPolicyLiveUpdater(
      {
        name: 'emergency-update-policy',
        releaseTag: 'orca-update-policy',
        assetName: 'emergency-update-policy.json',
        maxBytes: 4096,
        parse: () => ({ ok: false, error: 'unused' })
      },
      {
        userDataPath: tempDir,
        appVersion: '1.4.214',
        isPackaged: true,
        fetch: policyFetch
      }
    )
    await policyUpdater.start()
    policyUpdater.stop()
    expect(policyFetch).not.toHaveBeenCalled()
  })

  it('A-15: blocks orcaProfiles:transferProject to a local profile when managed policy requires sign-in', async () => {
    isSignInRequiredByManagedPolicy.mockReturnValue(true)
    getOrcaProfileListState.mockReturnValue({
      activeProfileId: 'cloud-1',
      profiles: [
        {
          id: 'cloud-1',
          name: 'Work',
          kind: 'cloud-linked',
          cloud: { userId: 'u1', cloudProfileId: 'cp1', email: 'a@b.c' }
        },
        {
          id: 'local-2',
          name: 'Personal Local',
          kind: 'local'
        }
      ]
    })

    type RegisteredHandler = Parameters<IpcHandleRegistrar['handle']>[1]
    const handlers = new Map<string, RegisteredHandler>()
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: managed-policy rejection throws before Store or OrcaAccountService methods are reached.
    const storeStub = {
      getSettings: () => ({}),
      flushPendingOrThrowAsync: vi.fn(async () => {})
    } as unknown as Store
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: transferProject does not invoke OrcaAccountService methods.
    const accountStub = {} as unknown as OrcaAccountService
    registerOrcaProfileActionHandlers(
      storeStub,
      accountStub,
      {},
      {
        handle: (channel, listener) => {
          handlers.set(channel, listener)
        }
      }
    )

    const transferHandler = handlers.get('orcaProfiles:transferProject')!
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: managed-policy rejection throws before event.sender is accessed.
    const invokeEvent = {
      sender: { isDestroyed: () => false, send: vi.fn() }
    } as unknown as Parameters<RegisteredHandler>[0]
    await expect(
      transferHandler(invokeEvent, {
        sourceProfileId: 'cloud-1',
        targetProfileId: 'local-2',
        repoId: 'repo-1',
        mode: 'copy'
      })
    ).rejects.toThrow('local_profile_disabled_by_managed_policy')
    expect(transferOrcaProfileProject).not.toHaveBeenCalled()
  })

  it('A-18: forbids plaintext API key disk fallback when encryption is unavailable and trims unused macOS privacy entitlements', async () => {
    const credsDir = join(tempDir, 'zcode-creds')
    vi.stubEnv('ORCA_ZCODE_CREDENTIALS_DIR', credsDir)

    setSecretStore({
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => '',
      describeProtectionGap: () => 'unavailable'
    })

    await expect(saveZcodePlanApiKey('glm-secret-api-key-123')).rejects.toThrow(
      /OS secret encryption is unavailable/
    )
    expect(existsSync(getZcodePlanApiKeyPath())).toBe(false)

    setSecretStore({
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(`sealed:${plain}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^sealed:/, ''),
      describeProtectionGap: () => null
    })

    await saveZcodePlanApiKey('glm-secret-api-key-123')
    const diskText = readFileSync(getZcodePlanApiKeyPath(), 'utf8')
    expect(diskText).toContain('encrypted:')
    expect(diskText).not.toContain('plaintext:')
    expect(diskText).not.toContain('glm-secret-api-key-123')
    _resetZcodePlanApiKeyCacheForTests()
    expect(await readZcodePlanApiKey()).toBe('glm-secret-api-key-123')

    const plistPath = resolve(import.meta.dirname, '../../resources/build/entitlements.mac.plist')
    const plistXml = readFileSync(plistPath, 'utf8')
    for (const removedKey of [
      'com.apple.security.device.bluetooth',
      'com.apple.security.device.camera',
      'com.apple.security.personal-information.addressbook',
      'com.apple.security.personal-information.calendars',
      'com.apple.security.personal-information.location'
    ]) {
      expect(plistXml).not.toContain(removedKey)
    }
  })
})
