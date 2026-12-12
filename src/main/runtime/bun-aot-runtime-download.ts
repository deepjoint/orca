import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { access, chmod, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'

export type SupportedBunAotPlatform = 'darwin' | 'linux' | 'win32'
export type SupportedBunAotArch = 'arm64' | 'x64'

export function resolveBunAotTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): { platform: SupportedBunAotPlatform; arch: SupportedBunAotArch } | null {
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') {
    return null
  }
  if (arch !== 'arm64' && arch !== 'x64') {
    return null
  }
  return { platform, arch }
}

export function bunAotRuntimeInstallPath(
  userDataPath: string,
  appVersion: string,
  platform: NodeJS.Platform = process.platform
): string {
  const exeSuffix = platform === 'win32' ? '.exe' : ''
  return join(userDataPath, 'runtime', 'bun-aot', appVersion, `orca-runtime${exeSuffix}`)
}

export function bunAotRuntimeDownloadUrl(
  _appVersion: string,
  _platform: SupportedBunAotPlatform,
  _arch: SupportedBunAotArch
): string | null {
  const override = process.env.ORCA_BUN_AOT_RUNTIME_URL?.trim()
  return override ? override : null
}

export async function bunAotFileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function downloadAndVerifyBunAotBinary(options: {
  url: string
  installPath: string
  signal: AbortSignal
  onProgress: (downloadedBytes: number, totalBytes: number | null) => void
  onVerifying: (downloadedBytes: number, totalBytes: number | null) => void
}): Promise<{ downloadedBytes: number; totalBytes: number }> {
  const { url, installPath, signal, onProgress, onVerifying } = options
  const tmpPath = `${installPath}.${randomUUID()}.download.tmp`

  await mkdir(dirname(installPath), { recursive: true })
  await rm(tmpPath, { force: true })

  try {
    signal.throwIfAborted()
    const response = await fetch(url, { signal, redirect: 'follow' })
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${String(response.status)} downloading ${url}`)
    }
    const contentLength = Number(response.headers.get('content-length') ?? '')
    const totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null
    onProgress(0, totalBytes)

    const hash = createHash('sha256')
    const out = createWriteStream(tmpPath, { mode: 0o600 })
    const reader = response.body.getReader()
    let downloadedBytes = 0

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          break
        }
        if (value && value.byteLength > 0) {
          downloadedBytes += value.byteLength
          hash.update(value)
          if (!out.write(value)) {
            await new Promise<void>((resolve) => out.once('drain', resolve))
          }
          onProgress(downloadedBytes, totalBytes)
        }
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        out.end((err?: Error | null) => (err ? reject(err) : resolve()))
      })
    }

    signal.throwIfAborted()
    if (totalBytes !== null && downloadedBytes !== totalBytes) {
      throw new Error(
        `Truncated runtime download (expected ${String(totalBytes)} bytes, got ${String(downloadedBytes)})`
      )
    }

    onVerifying(downloadedBytes, totalBytes)
    const expectedSha = await fetchRequiredSha256(`${url}.sha256`, signal)
    signal.throwIfAborted()
    const actualSha = hash.digest('hex')
    if (expectedSha !== actualSha) {
      throw new Error(
        `Checksum mismatch (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`
      )
    }

    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o755)
    }
    signal.throwIfAborted()
    await rename(tmpPath, installPath)

    return { downloadedBytes, totalBytes: totalBytes ?? downloadedBytes }
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}

async function fetchRequiredSha256(url: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const res = await fetch(url, { signal, redirect: 'follow' })
  if (!res.ok) {
    throw new Error(`HTTP ${String(res.status)} downloading checksum ${url}`)
  }
  const text = (await res.text()).trim()
  signal.throwIfAborted()
  const match = /^([a-fA-F0-9]{64})\b/.exec(text)
  if (!match) {
    throw new Error('Missing or malformed SHA-256 checksum for Bun AOT runtime binary')
  }
  return match[1].toLowerCase()
}
