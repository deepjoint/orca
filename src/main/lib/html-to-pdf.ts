import { app, BrowserWindow, session } from 'electron'
import { writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

export class ExportTimeoutError extends Error {
  constructor(message = 'Export timed out') {
    super(message)
    this.name = 'ExportTimeoutError'
  }
}

const EXPORT_TIMEOUT_MS = 60_000
const PDF_EXPORT_PARTITION = 'pdf-export-sandbox'
const activeAllowedExportUrls = new Set<string>()
let exportSessionRequestGuardInstalled = false

export const PDF_EXPORT_CSP =
  "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; media-src 'none'; object-src 'none'; frame-src 'none';"

function stripHtmlCommentsKeepingOffsets(html: string): string {
  return html.replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) => ' '.repeat(comment.length))
}

export function injectExportCspMeta(html: string): string {
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${PDF_EXPORT_CSP}">`
  const uncommented = stripHtmlCommentsKeepingOffsets(html)
  const headMatch = /<head\b[^>]*>/i.exec(uncommented)
  if (headMatch) {
    const beforeHead = uncommented.slice(0, headMatch.index)
    // Only inject into an existing <head> if it is outside comments and precedes executable/subresource tags.
    if (!/<(?:script|iframe|frame|object|embed|link|meta|base|body)\b/i.test(beforeHead)) {
      const insertAt = headMatch.index + headMatch[0].length
      return `${html.slice(0, insertAt)}${metaTag}${html.slice(insertAt)}`
    }
  }
  const doctypeMatch = /^\s*<!DOCTYPE[^>]*>/i.exec(uncommented)
  if (doctypeMatch) {
    const afterDoctype = doctypeMatch[0].length
    return `${html.slice(0, afterDoctype)}<head>${metaTag}</head>${html.slice(afterDoctype)}`
  }
  return `<!DOCTYPE html><html><head>${metaTag}</head><body>${html}</body></html>`
}

export function isAllowedPdfExportRequestUrl(requestUrl: string, allowedFileUrl: string): boolean {
  let parsedRequest: URL
  let parsedAllowed: URL
  try {
    parsedRequest = new URL(requestUrl)
    parsedAllowed = new URL(allowedFileUrl)
  } catch {
    return false
  }
  if (parsedRequest.protocol === 'data:' || parsedRequest.protocol === 'blob:') {
    return true
  }
  if (parsedRequest.protocol === 'about:' && parsedRequest.pathname === 'blank') {
    return true
  }
  if (parsedRequest.protocol !== 'file:') {
    return false
  }
  return (
    parsedRequest.origin === parsedAllowed.origin &&
    parsedRequest.pathname === parsedAllowed.pathname
  )
}

// Printing captures the current paint; wait for inline data/blob images to decode.
const WAIT_FOR_IMAGES_SCRIPT = `
new Promise((resolve) => {
  const imgs = Array.from(document.images || [])
  if (imgs.length === 0) { resolve(); return }
  let remaining = imgs.length
  const done = () => { remaining -= 1; if (remaining <= 0) resolve() }
  imgs.forEach((img) => {
    if (img.complete) { done(); return }
    img.addEventListener('load', done, { once: true })
    img.addEventListener('error', done, { once: true })
  })
})
`

export async function htmlToPdf(html: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted()
  const tempDir = app.getPath('temp')
  const tempPath = path.join(tempDir, `orca-export-${randomUUID()}.html`)
  const tempFileUrl = pathToFileURL(tempPath).href
  const hardenedHtml = injectExportCspMeta(html)

  // Exclusive creation prevents writing through pre-seated symlinks; EEXIST paths belong to someone else.
  try {
    await writeFile(tempPath, hardenedHtml, {
      encoding: 'utf-8',
      flag: 'wx',
      mode: 0o600,
      ...(signal ? { signal } : {})
    })
  } catch (error) {
    if (isAlreadyExists(error)) {
      throw error
    }
    await removeOwnTempDocument(tempPath)
    throw error
  }

  try {
    signal?.throwIfAborted()
    const exportSession = session.fromPartition(PDF_EXPORT_PARTITION, { cache: false })
    activeAllowedExportUrls.add(tempFileUrl)
    if (!exportSessionRequestGuardInstalled) {
      exportSession.webRequest.onBeforeRequest((details, callback) => {
        const allowed = [...activeAllowedExportUrls].some((allowedUrl) =>
          isAllowedPdfExportRequestUrl(details.url, allowedUrl)
        )
        callback({ cancel: !allowed })
      })
      exportSessionRequestGuardInstalled = true
    }

    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        session: exportSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        // Page scripts are blocked by the injected default-src 'none' CSP; isolated-world image probe stays runnable.
        javascript: true
      }
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event, navigationUrl) => {
      if (!isAllowedPdfExportRequestUrl(navigationUrl, tempFileUrl)) {
        event.preventDefault()
      }
    })

    let timer: NodeJS.Timeout | undefined
    let removeAbortListener: (() => void) | undefined
    let removeLoadListeners: (() => void) | undefined

    try {
      const abortPromise = new Promise<never>((_resolve, reject) => {
        if (!signal) {
          return
        }
        const abort = (): void => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        removeAbortListener = () => signal.removeEventListener('abort', abort)
        if (signal.aborted) {
          abort()
        }
      })
      // Bound loading too: a non-yielding document never fires load completion or failure.
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ExportTimeoutError()), EXPORT_TIMEOUT_MS)
      })

      const loadAndPrint = (async (): Promise<Buffer> => {
        signal?.throwIfAborted()
        const loadPromise = new Promise<void>((resolve, reject) => {
          const finish = (): void => resolve()
          const fail = (
            _event: Electron.Event,
            errorCode: number,
            errorDescription: string
          ): void => {
            reject(new Error(`Failed to load export document: ${errorDescription} (${errorCode})`))
          }
          win.webContents.once('did-finish-load', finish)
          win.webContents.once('did-fail-load', fail)
          removeLoadListeners = () => {
            win.webContents.removeListener('did-finish-load', finish)
            win.webContents.removeListener('did-fail-load', fail)
          }
        })

        await Promise.all([win.loadFile(tempPath), loadPromise])
        signal?.throwIfAborted()
        await win.webContents.mainFrame.executeJavaScript(WAIT_FOR_IMAGES_SCRIPT, true)
        signal?.throwIfAborted()
        return win.webContents.printToPDF({
          printBackground: true,
          pageSize: 'A4',
          margins: {
            top: 0.75,
            bottom: 0.75,
            left: 0.75,
            right: 0.75
          }
        })
      })()

      return await Promise.race([loadAndPrint, timeoutPromise, abortPromise])
    } finally {
      removeAbortListener?.()
      removeLoadListeners?.()
      if (timer) {
        clearTimeout(timer)
      }
      if (!win.isDestroyed()) {
        win.destroy()
      }
      activeAllowedExportUrls.delete(tempFileUrl)
      if (activeAllowedExportUrls.size === 0) {
        exportSession.webRequest.onBeforeRequest(null)
        exportSessionRequestGuardInstalled = false
        await exportSession.clearStorageData().catch(() => {})
      }
    }
  } finally {
    await removeOwnTempDocument(tempPath)
  }
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST'
}

// unlink removes the entry without following a symlink swapped in by another process.
async function removeOwnTempDocument(tempPath: string): Promise<void> {
  try {
    await unlink(tempPath)
  } catch {
    // Best-effort temp cleanup must not turn successful export into failure.
  }
}
