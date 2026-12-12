import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadAndVerifyBunAotBinary } from './bun-aot-runtime-download'
import { bunAotRuntimeDownloadUrl, BunAotRuntimeManager } from './bun-aot-runtime-manager'

describe('A-01 Bun AOT runtime download & manager cleanroom hardening', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deepjoint-bun-aot-test-'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    rmSync(dir, { recursive: true, force: true })
  })

  it('disables upstream stablyai/orca download URL by default unless ORCA_BUN_AOT_RUNTIME_URL is set', async () => {
    vi.stubEnv('ORCA_BUN_AOT_RUNTIME_URL', '')
    expect(bunAotRuntimeDownloadUrl('1.4.214', 'darwin', 'arm64')).toBeNull()

    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const manager = new BunAotRuntimeManager(dir, '1.4.214')
    const status = await manager.install()
    expect(status.state).toBe('error')
    expect(status.error).toContain('ORCA_BUN_AOT_RUNTIME_URL')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('fails closed when .sha256 checksum is missing (404) or malformed', async () => {
    const payload = Buffer.from('binary-payload-bytes')
    const installPath = join(dir, 'orca-runtime')

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input)
        if (url.endsWith('.sha256')) {
          return new Response('not found', { status: 404 })
        }
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) }
        })
      })
    )

    await expect(
      downloadAndVerifyBunAotBinary({
        url: 'https://runtime.deepjoint.example/orca-runtime',
        installPath,
        signal: new AbortController().signal,
        onProgress: () => {},
        onVerifying: () => {}
      })
    ).rejects.toThrow(/HTTP 404 downloading checksum/)
    expect(existsSync(installPath)).toBe(false)
  })

  it('fails closed when stream is truncated relative to Content-Length', async () => {
    const payload = Buffer.from('partial-payload')
    const sha = createHash('sha256').update(payload).digest('hex')
    const installPath = join(dir, 'orca-runtime-truncated')

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input)
        if (url.endsWith('.sha256')) {
          return new Response(`${sha}  orca-runtime\n`, { status: 200 })
        }
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength + 64) }
        })
      })
    )

    await expect(
      downloadAndVerifyBunAotBinary({
        url: 'https://runtime.deepjoint.example/orca-runtime',
        installPath,
        signal: new AbortController().signal,
        onProgress: () => {},
        onVerifying: () => {}
      })
    ).rejects.toThrow(/Truncated runtime download/)
    expect(existsSync(installPath)).toBe(false)
  })

  it('propagates abort during checksum fetch without installing the unverified binary', async () => {
    const payload = Buffer.from('abortable-payload')
    const installPath = join(dir, 'orca-runtime-aborted')
    const controller = new AbortController()

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input)
        if (url.endsWith('.sha256')) {
          controller.abort(new DOMException('Cancelled', 'AbortError'))
          throw controller.signal.reason
        }
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) }
        })
      })
    )

    await expect(
      downloadAndVerifyBunAotBinary({
        url: 'https://runtime.deepjoint.example/orca-runtime',
        installPath,
        signal: controller.signal,
        onProgress: () => {},
        onVerifying: () => {}
      })
    ).rejects.toThrow()
    expect(existsSync(installPath)).toBe(false)
  })

  it('installs binary only when Content-Length and SHA-256 checksum both verify', async () => {
    const payload = Buffer.from('verified-bun-aot-binary')
    const sha = createHash('sha256').update(payload).digest('hex')
    const installPath = join(dir, 'orca-runtime-ok')

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input)
        if (url.endsWith('.sha256')) {
          return new Response(`${sha}  orca-runtime\n`, { status: 200 })
        }
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) }
        })
      })
    )

    const result = await downloadAndVerifyBunAotBinary({
      url: 'https://runtime.deepjoint.example/orca-runtime',
      installPath,
      signal: new AbortController().signal,
      onProgress: () => {},
      onVerifying: () => {}
    })
    expect(result).toEqual({
      downloadedBytes: payload.byteLength,
      totalBytes: payload.byteLength
    })
    expect(readFileSync(installPath)).toEqual(payload)
  })
})
