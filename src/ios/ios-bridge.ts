// The iOS bridge: the only door between this page and the Swift host.
//
// Two WebKit message handlers and one global, nothing else (IOS-SPEC §3):
//   colamd        JS → Swift, answers with a value (WKScriptMessageHandlerWithReply)
//   colamdNotify  JS → Swift, fire and forget
//   window.__colamdIOSDispatch(event, payload)   Swift → JS, may return a value
//
// Both handlers take `{ method, params }`. Without a host (a plain browser, the
// headless self-test) the bridge falls back to an in-memory mock so the page
// still boots and can be driven from the console.

export interface Bootstrap {
  docId: string
  fileName: string
  text: string
  revision: number
  theme: string
  fontSize: number
  colorScheme: 'light' | 'dark'
  keyboardBarEnabled: boolean
  /** Bumped by the host for every page it builds; stale pages are refused (IOS-SPEC §5). */
  pageGeneration: number
  /** Optional: the host's last seen draft sequence, so a rebuilt page keeps counting up. */
  seq?: number
  /** Present when `text` is an unsaved draft restored after a WebContent crash. */
  savedText?: string
  hasExternalConflict?: boolean
}

export interface SaveResult { revision: number; savedAt?: string | number }

export type InvokeMethod =
  | 'getBootstrap'
  | 'saveDocument'
  | 'requestParentDirectoryAccess'
  | 'readTextFile'
  | 'getPreference'
  | 'setPreference'

export type NotifyMethod =
  | 'rendererReady'
  | 'dirtyChanged'
  | 'outlineChanged'
  | 'statsChanged'
  | 'openExternal'
  | 'logError'
  | 'focusChanged'
  | 'openLink'
  | 'selectionChanged'

export type DispatchEvent =
  | 'load-document'
  | 'external-change'
  | 'external-conflict'
  | 'appearance-changed'
  | 'set-mode'
  | 'mobile-command'
  | 'search'
  | 'search-close'
  | 'keyboard-inset'

export type DispatchHandler = (event: DispatchEvent, payload: Record<string, unknown>) => unknown

interface ReplyHandler { postMessage(message: unknown): Promise<unknown> }
interface NotifyHandler { postMessage(message: unknown): void }

declare global {
  interface Window {
    webkit?: { messageHandlers?: { colamd?: ReplyHandler; colamdNotify?: NotifyHandler } }
    __COLAMD_BOOTSTRAP__?: Partial<Bootstrap> & { bgColor?: string }
    __colamdIOSDispatch?: (event: DispatchEvent, payload?: Record<string, unknown>) => Promise<unknown>
    __colamdIOSMock?: { saves: Array<{ text: string; revision: number }>; notes: Array<{ method: string; params: unknown }> }
  }
}

const host = () => window.webkit?.messageHandlers

export function hasNativeHost(): boolean {
  return Boolean(host()?.colamd)
}

/**
 * Decided once, at load. A page that started inside the app and later finds the
 * handlers gone (torn-down host) must fail loudly: falling back to the mock there
 * would report a save that never reached the disk as a success.
 */
const MOCK_MODE = !hasNativeHost()

/** Every message names the page it comes from: the host refuses stale pages. */
const page = { docId: '', pageGeneration: null as number | null }

export function setPageIdentity(docId: string, pageGeneration: number | null): void {
  page.docId = docId
  page.pageGeneration = pageGeneration
}

export class BridgeUnavailableError extends Error {
  constructor(method: string) {
    super(`bridge unavailable: ${method}`)
    this.name = 'BridgeUnavailableError'
  }
}

// --- mock (browser / headless self-test only) ---

const mock = {
  saves: [] as Array<{ text: string; revision: number }>,
  notes: [] as Array<{ method: string; params: unknown }>,
  revision: 1,
  prefs: new Map<string, unknown>(),
}

async function mockInvoke(method: InvokeMethod, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'getBootstrap': {
      const boot = window.__COLAMD_BOOTSTRAP__ ?? {}
      const { MOCK_SAMPLE } = await import('./mock-sample')
      return {
        docId: 'mock-doc',
        fileName: '欢迎使用 ColaMD.md',
        text: MOCK_SAMPLE,
        revision: mock.revision,
        theme: boot.theme ?? 'elegant',
        fontSize: boot.fontSize ?? 18,
        colorScheme: boot.colorScheme ?? 'light',
        keyboardBarEnabled: true,
        pageGeneration: 1,
      } satisfies Bootstrap
    }
    case 'saveDocument':
      mock.revision += 1
      mock.saves.push({ text: String(params.text ?? ''), revision: mock.revision })
      return { revision: mock.revision, savedAt: Date.now() } satisfies SaveResult
    case 'requestParentDirectoryAccess':
      return { granted: false }
    case 'readTextFile':
      return { text: null }
    case 'getPreference':
      return { value: mock.prefs.get(String(params.key)) ?? null }
    case 'setPreference':
      mock.prefs.set(String(params.key), params.value)
      return { ok: true }
  }
}

if (MOCK_MODE) window.__colamdIOSMock = { saves: mock.saves, notes: mock.notes }

// --- public API ---

export async function invoke<T = unknown>(method: InvokeMethod, params: Record<string, unknown> = {}): Promise<T> {
  if (MOCK_MODE) return (await mockInvoke(method, params)) as T
  const handler = host()?.colamd
  if (!handler) throw new BridgeUnavailableError(method)
  return (await handler.postMessage({ method, params: withIdentity(params) })) as T
}

function withIdentity(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...params }
  if (out.docId === undefined && page.docId) out.docId = page.docId
  if (out.pageGeneration === undefined && page.pageGeneration !== null) out.pageGeneration = page.pageGeneration
  return out
}

export function notify(method: NotifyMethod, params: Record<string, unknown> = {}): void {
  const message = { method, params: withIdentity(params) }
  if (MOCK_MODE) {
    mock.notes.push(message)
    return
  }
  const handler = host()?.colamdNotify
  if (!handler) return
  try {
    handler.postMessage(message)
  } catch {
    // A torn-down host must not take the editor down with it.
  }
}

export function logError(message: string): void {
  notify('logError', { message })
}

/**
 * Install the Swift → JS entry point. Each call replaces the previous handler.
 *
 * A failure is rethrown, so `callAsyncJavaScript` reports it to Swift as an error:
 * the host must never read a refused or broken dispatch as a plain empty answer.
 */
export function installDispatch(handler: DispatchHandler): void {
  window.__colamdIOSDispatch = async (event, payload = {}) => {
    try {
      const result = await handler(event, payload ?? {})
      return result ?? null
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logError(`dispatch ${event}: ${message}`)
      throw error instanceof Error ? error : new Error(message)
    }
  }
}
