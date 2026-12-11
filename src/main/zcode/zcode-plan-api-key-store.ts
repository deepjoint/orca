import {
  inCredentialFileOrder,
  credentialFileExists,
  hardenCredentialFile,
  writeCredentialEnvelope as writeSecureFile
} from '../credentials/credential-file-io'
import { getSecretStore } from '../../shared/secure-storage/secret-store'
import { readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { SecretAtRestProtection } from '../../shared/secure-storage/secret-at-rest-protection'

const ZCODE_PLAN_API_KEY_FILE = 'zcode-plan-api-key.enc'
export const API_KEY_ENVELOPE_PREFIX = 'orca-zcode-plan-api-key:v1:'
let cachedZcodePlanApiKey: string | null = null
let warnedZcodePlanApiKeyStatusHardenFailure = false

type ZcodePlanApiKeyEnvelope = {
  kind: 'encrypted' | 'plaintext'
  payload: Buffer
}

export function getZcodePlanApiKeyPath(): string {
  const customDir = process.env.ORCA_ZCODE_CREDENTIALS_DIR?.trim()
  return join(customDir || join(homedir(), '.deepjoint-orca'), ZCODE_PLAN_API_KEY_FILE)
}

export function _resetZcodePlanApiKeyCacheForTests(): void {
  cachedZcodePlanApiKey = null
}

function encodeApiKeyEnvelope(kind: ZcodePlanApiKeyEnvelope['kind'], payload: Buffer): string {
  return `${API_KEY_ENVELOPE_PREFIX}${kind}:${payload.toString('base64')}`
}

function decodeApiKeyEnvelope(raw: Buffer): ZcodePlanApiKeyEnvelope {
  const text = raw.toString('utf8')
  if (!text.startsWith(API_KEY_ENVELOPE_PREFIX)) {
    throw new Error('GLM Coding Plan API key could not be decrypted')
  }
  const rest = text.slice(API_KEY_ENVELOPE_PREFIX.length)
  const separator = rest.indexOf(':')
  if (separator === -1) {
    throw new Error('GLM Coding Plan API key could not be decrypted')
  }
  const kind = rest.slice(0, separator)
  if (kind !== 'encrypted' && kind !== 'plaintext') {
    throw new Error('GLM Coding Plan API key could not be decrypted')
  }
  return {
    kind,
    payload: Buffer.from(rest.slice(separator + 1), 'base64')
  }
}

function readEnvelope(envelope: ZcodePlanApiKeyEnvelope): string {
  if (envelope.kind === 'plaintext') {
    return envelope.payload.toString('utf8')
  }
  if (!getSecretStore().isEncryptionAvailable()) {
    throw new Error('GLM Coding Plan API key could not be decrypted')
  }
  return getSecretStore().decryptString(envelope.payload)
}

export async function hasZcodePlanApiKey(): Promise<boolean> {
  return inCredentialFileOrder(`${getZcodePlanApiKeyPath()}.mutation`, async () => {
    const keyPath = getZcodePlanApiKeyPath()
    if (!(await credentialFileExists(keyPath))) {
      return false
    }
    try {
      await hardenCredentialFile(keyPath)
    } catch (error) {
      if (!warnedZcodePlanApiKeyStatusHardenFailure) {
        warnedZcodePlanApiKeyStatusHardenFailure = true
        console.warn(
          '[zcode] Failed to harden GLM Coding Plan API key file while checking status',
          error
        )
      }
    }
    return true
  })
}

export async function getZcodePlanApiKeyProtection(): Promise<SecretAtRestProtection | null> {
  return inCredentialFileOrder(`${getZcodePlanApiKeyPath()}.mutation`, async () => {
    const keyPath = getZcodePlanApiKeyPath()
    if (!(await credentialFileExists(keyPath))) {
      return null
    }
    try {
      const envelope = decodeApiKeyEnvelope(await readFile(keyPath))
      return envelope.kind === 'plaintext' ? 'plaintext' : 'sealed'
    } catch {
      return null
    }
  })
}

export async function saveZcodePlanApiKey(key: string): Promise<void> {
  return inCredentialFileOrder(`${getZcodePlanApiKeyPath()}.mutation`, async () => {
    const trimmed = key.trim()
    if (!trimmed) {
      throw new Error('GLM Coding Plan API key is required')
    }
    if (/[\r\n]/.test(trimmed)) {
      throw new Error('GLM Coding Plan API key must be a single line')
    }
    if (!getSecretStore().isEncryptionAvailable()) {
      throw new Error(
        'GLM Coding Plan API key could not be stored securely: OS secret encryption is unavailable'
      )
    }
    await writeSecureFile(
      getZcodePlanApiKeyPath(),
      encodeApiKeyEnvelope('encrypted', getSecretStore().encryptString(trimmed))
    )
    cachedZcodePlanApiKey = trimmed
  })
}

export async function readZcodePlanApiKey(): Promise<string | null> {
  return inCredentialFileOrder(`${getZcodePlanApiKeyPath()}.mutation`, async () => {
    if (cachedZcodePlanApiKey !== null) {
      return cachedZcodePlanApiKey
    }
    const keyPath = getZcodePlanApiKeyPath()
    if (!(await credentialFileExists(keyPath))) {
      return null
    }
    // Separate hardening from decryption so ACL/chmod faults cannot masquerade as decrypt failures.
    try {
      await hardenCredentialFile(keyPath)
    } catch (error) {
      console.warn('[zcode] Failed to harden GLM Coding Plan API key file while reading', error)
    }
    try {
      const raw = await readFile(keyPath)
      const envelope = decodeApiKeyEnvelope(raw)
      cachedZcodePlanApiKey = readEnvelope(envelope)
      return cachedZcodePlanApiKey
    } catch (error) {
      console.error('[zcode] failed to decode/decrypt GLM Coding Plan API key', error)
      throw new Error('GLM Coding Plan API key could not be decrypted')
    }
  })
}

export async function clearZcodePlanApiKey(): Promise<void> {
  return inCredentialFileOrder(`${getZcodePlanApiKeyPath()}.mutation`, async () => {
    cachedZcodePlanApiKey = null
    await rm(getZcodePlanApiKeyPath(), { force: true })
  })
}
