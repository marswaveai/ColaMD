// ColaMD for iOS: the editor canvas inside the app's WKWebView.
//
// The same editor core and the same twelve themes as the desktop app, with the
// desktop chrome left out. The Swift side owns everything around the page (the
// navigation bar, outline drawer, find bar, keyboard bar, conflict dialog); this
// file only owns the document canvas and talks to Swift through ios-bridge.ts.
//
// Rules this file exists to keep:
//   1. Programmatic loads never count as edits and never reach the undo stack
//      (design.md: 程序化载入不算用户编辑), in either mode.
//   2. Nothing is saved, switched or reloaded while an IME composition is open: the
//      pinyin buffer is not text yet, and replacing the document under it loses
//      characters.
//   3. An external change on a clean document is applied as the smallest edit, so
//      the caret and the scroll position stay where the reader left them.
//   4. Exactly one surface is on screen: the rendered view or the source textarea
//      (desktop main.ts enterSourceMode / base.css #editor.hidden). The one on
//      screen is the one that holds the truth.
//   5. Every message names its page (docId + pageGeneration) and carries a
//      monotonic seq; a refusal is an explicit answer, never a silent success.

import { type Text, EditorSelection, StateEffect, StateField, Transaction } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'
import {
  createEditor, finishEditorComposition, getEditorView, getMarkdown, jumpToLine,
  remeasureEditor, setEditorEditable, setImageUrlResolver, setMarkdown,
} from '../renderer/editor/editor'
import { documentStats } from '../renderer/editor/statistics'
import { findTextMatches } from '../renderer/editor/table-editing'
import { setSearchHighlight } from '../renderer/editor/search-highlight'
import { applyTheme, onThemeChange } from '../renderer/themes/theme-manager'
import {
  type Bootstrap, type DispatchEvent, hasNativeHost, installDispatch, invoke, logError, notify, setPageIdentity,
} from './ios-bridge'
import { cmTarget, headingLevelOf, isMobileCommand, planSourceEnter, runMobileCommand, textareaTarget } from './mobile-commands'
import { exitFenceSpec, fenceAt, iosBlockEdges } from './ios-blocks'
import {
  type LinkSpan, type SelectionContext, LinkChip, contextKey, installTapToOpen, linkAt, linkInText, onSelectionUpdate,
} from './ios-links'
import '../renderer/themes/base.css'
import '../renderer/themes/premium.css'
import '../renderer/themes/editor-preview.css'
import './ios.css'

// --- the one editor link the editor core may reach for ---
// The core only ever calls window.electronAPI optionally (check-invariants guards
// that). Two of those calls make sense on a phone; route them to the host.
;(window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
  openExternal: (url: string) => notify('openExternal', { url }),
  readClipboardText: async () => {
    try { return await navigator.clipboard.readText() } catch { return '' }
  },
}

const THEMES = new Set([
  'light', 'dark', 'elegant', 'sepia', 'notion', 'bear', 'writer',
  'solarized-dark', 'nord', 'gruvbox', 'dracula', 'midnight',
])

const AUTOSAVE_DELAY = 700
const DRAFT_THROTTLE = 200
const META_DELAY = 350
/** How long a forced commit (blur) may take before leaving or switching gives up. */
const COMMIT_TIMEOUT = 1200
/** The composition watchdog: re-checks, never unlocks while the field is still in use. */
const COMPOSITION_WATCHDOG = 15000

// --- document session ---

const session = {
  docId: '',
  fileName: '',
  revision: 0,
  /** From getBootstrap; null until the host named this page. */
  pageGeneration: null as number | null,
  /** The buffer as it last went to (or came from) disk. Dirty = doc differs from it. */
  savedDoc: null as Text | null,
  savedText: '',
  dirty: false,
  /** Monotonic within the page: every user edit and every programmatic buffer change. */
  seq: 0,
  mode: 'preview' as 'preview' | 'source',
  /** Set by external-conflict: the host decides, autosave waits. */
  conflictPaused: false,
  /** Set by prepareToLeave: no new edits, no new autosave, until resumeEditing. */
  frozen: false,
}

const sourceEl = () => document.getElementById('source-editor') as HTMLTextAreaElement
const editorEl = () => document.getElementById('editor') as HTMLElement

function currentText(): string {
  return session.mode === 'source' ? sourceEl().value : getMarkdown()
}

function computeDirty(): boolean {
  if (session.mode === 'source') return sourceEl().value !== session.savedText
  const view = getEditorView()
  if (view && session.savedDoc) return !view.state.doc.eq(session.savedDoc)
  return getMarkdown() !== session.savedText
}

function markSaved(text: string, revision: number): void {
  session.savedText = text
  session.revision = revision
  const view = getEditorView()
  // Only reuse the live doc as the baseline if it still holds exactly what was saved.
  session.savedDoc = view && view.state.doc.length === text.length && view.state.doc.toString() === text ? view.state.doc : null
}

function identity(): { docId: string; pageGeneration: number | null } {
  return { docId: session.docId, pageGeneration: session.pageGeneration }
}

/** True while the page itself writes the buffer: those writes are not user edits. */
let loadingProgrammatically = false

// --- IME composition guard ---

let composing = false
let compositionTarget: Element | null = null
let compositionTimer: ReturnType<typeof setTimeout> | null = null
const pendingWhileComposing: Array<() => void> = []

function isComposing(): boolean {
  return composing || Boolean(getEditorView()?.composing)
}

/** Run `task` now, or once the open composition commits. Resolves with its result. */
function afterComposition<T>(task: () => T): Promise<T> {
  if (!isComposing()) return Promise.resolve(task())
  return new Promise<T>((resolve, reject) => {
    pendingWhileComposing.push(() => {
      try { resolve(task()) } catch (error) { reject(error) }
    })
  })
}

function compositionEnded(): void {
  composing = false
  compositionTarget = null
  if (compositionTimer) { clearTimeout(compositionTimer); compositionTimer = null }
  // WebKit may still be inside its own compositionend handler: let CodeMirror
  // apply the committed text first.
  setTimeout(() => {
    if (isComposing()) return
    const tasks = pendingWhileComposing.splice(0)
    for (const task of tasks) task()
    if (!session.frozen) scheduleAutosave()
  }, 0)
}

/**
 * iOS can miss compositionend when the app goes to the background, so the guard
 * must not lock forever. But a candidate bar left open while the user thinks (in
 * the rendered view or the source textarea) sends nothing for a long time: the
 * watchdog only unlocks once the composing field has lost focus or the page is
 * hidden. While the field is still in use it just looks again later.
 */
function armCompositionWatchdog(): void {
  if (compositionTimer) clearTimeout(compositionTimer)
  compositionTimer = setTimeout(() => {
    compositionTimer = null
    if (!composing) return
    const active = document.activeElement
    const stillInUse = document.visibilityState === 'visible' && compositionTarget !== null &&
      active !== null && (compositionTarget === active || compositionTarget.contains(active))
    if (stillInUse) armCompositionWatchdog()
    else compositionEnded()
  }, COMPOSITION_WATCHDOG)
}

document.addEventListener('compositionstart', (event) => {
  composing = true
  const target = event.target as Element | null
  compositionTarget = target?.closest?.('.cm-content, #source-editor') ?? target
  armCompositionWatchdog()
}, true)
document.addEventListener('compositionupdate', () => { if (composing) armCompositionWatchdog() }, true)
document.addEventListener('compositionend', compositionEnded, true)
document.addEventListener('blur', () => { if (composing) compositionEnded() }, true)

/**
 * Commit the open composition now and wait for the committed text. The rendered
 * view commits through the table extension; a textarea commits when it loses
 * focus. Resolves false when the composition is still open after the timeout:
 * the caller must not switch, leave or snapshot over an uncommitted buffer.
 */
async function commitComposition(timeout = COMMIT_TIMEOUT): Promise<boolean> {
  finishEditorComposition()
  if (!isComposing()) return true
  const active = document.activeElement as HTMLElement | null
  if (active && (active === sourceEl() || getEditorView()?.contentDOM.contains(active))) active.blur()
  if (!isComposing()) {
    // The blur ended it; let the committed text land before reading it.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    return !isComposing()
  }
  return new Promise<boolean>((resolve) => {
    let done = false
    const timer = setTimeout(() => { if (!done) { done = true; resolve(!isComposing()) } }, timeout)
    pendingWhileComposing.push(() => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(true)
    })
  })
}

// --- freezing (leaving, conflict decisions) ---

function setFrozen(frozen: boolean): void {
  session.frozen = frozen
  setEditorEditable(!frozen)
  sourceEl().readOnly = frozen
  // 冻结期间连待办勾选框等 DOM 交互也一并禁止，防止鼠标/触控在退出途中改动文档
  document.body.classList.toggle('ios-frozen', frozen)
  if (frozen && autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null }
}

// --- dirty, draft and autosave ---

let draftTimer: ReturnType<typeof setTimeout> | null = null
let autosaveTimer: ReturnType<typeof setTimeout> | null = null
let metaTimer: ReturnType<typeof setTimeout> | null = null

function sendDraft(): void {
  if (draftTimer) { clearTimeout(draftTimer); draftTimer = null }
  notify('dirtyChanged', { ...identity(), dirty: session.dirty, seq: session.seq, text: currentText() })
}

/** Every user edit lands here, from either mode. */
function onUserEdit(): void {
  const wasDirty = session.dirty
  session.dirty = computeDirty()
  session.seq += 1
  if (!wasDirty && session.dirty) {
    // clean → dirty goes out at once: the host must never think a dirty buffer is clean.
    sendDraft()
  } else if (!draftTimer) {
    draftTimer = setTimeout(sendDraft, DRAFT_THROTTLE)
  }
  scheduleAutosave()
  scheduleMeta()
}

function scheduleAutosave(): void {
  if (autosaveTimer) clearTimeout(autosaveTimer)
  if (session.frozen || session.conflictPaused) { autosaveTimer = null; return }
  autosaveTimer = setTimeout(() => {
    autosaveTimer = null
    if (isComposing()) { void afterComposition(() => scheduleAutosave()); return }
    void saveNow()
  }, AUTOSAVE_DELAY)
}

interface SaveOutcome { ok: boolean; error?: string }

/** The save in flight, if any: later saves queue behind it instead of returning early. */
let inflight: Promise<SaveOutcome> | null = null

function savePrecondition(): string | null {
  if (!session.docId) return 'no document'
  if (session.conflictPaused) return 'conflict pending'
  if (session.frozen) return 'editing is frozen'
  if (hasNativeHost() && session.pageGeneration === null) return 'page has no pageGeneration'
  return null
}

/**
 * Write the buffer as it is now. Waits for a save already in flight (it never
 * returns early because one is running), and resolves ok only once the text read
 * here has been confirmed by the host. Callers commit any composition first.
 */
async function saveNow(): Promise<SaveOutcome> {
  if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null }
  while (inflight) await inflight
  session.dirty = computeDirty()
  if (!session.dirty) return { ok: true }
  const blocked = savePrecondition()
  if (blocked) return { ok: false, error: blocked }
  const text = currentText()
  const { docId, pageGeneration } = identity()
  const seq = session.seq
  const run = (async (): Promise<SaveOutcome> => {
    try {
      const result = await invoke<{ revision?: unknown }>('saveDocument', {
        docId, pageGeneration, revision: session.revision, seq, text,
      })
      if (docId !== session.docId || pageGeneration !== session.pageGeneration) return { ok: false, error: 'document changed during save' }
      if (!result || typeof result.revision !== 'number') throw new Error('saveDocument: reply has no revision')
      markSaved(text, result.revision)
      session.dirty = computeDirty()
      sendDraft()
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logError(`save failed: ${message}`)
      return { ok: false, error: message }
    }
  })()
  inflight = run
  try {
    return await run
  } finally {
    if (inflight === run) inflight = null
    // Typed while the write was out: those edits get their own save.
    if (session.dirty && !session.frozen) scheduleAutosave()
  }
}

/** flushSave: commit the composition, wait for every write, save until clean or refused. */
async function flushSave(): Promise<Record<string, unknown>> {
  const committed = await commitComposition()
  sendDraft()
  let outcome: SaveOutcome = committed ? { ok: true } : { ok: false, error: 'composition still open' }
  if (committed) {
    for (let attempt = 0; attempt < 3; attempt++) {
      outcome = await saveNow()
      if (!outcome.ok || !computeDirty()) break
    }
  }
  const draft = captureDraft()
  const ok = outcome.ok && !draft.dirty
  return { ...draft, ok, revision: session.revision, ...(ok ? {} : { error: outcome.error ?? 'still dirty' }) }
}

// --- outline and statistics, both read from the text (desktop main.ts does the same) ---

interface Heading { level: number; title: string; line: number }

function outlineOf(content: string): Heading[] {
  const items: Heading[] = []
  let fence: { char: string; length: number } | null = null
  content.split('\n').forEach((line, index) => {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      if (!fence) fence = { char: marker[0], length: marker.length }
      else if (marker[0] === fence.char && marker.length >= fence.length) fence = null
      return
    }
    if (fence) return
    const match = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(line)
    if (!match) return
    const title = match[2].replace(/!?(?:\[([^\]]*)\])\([^)]*\)/g, '$1').replace(/[*_`]/g, '').trim()
    if (title) items.push({ level: match[1].length, title, line: index })
  })
  return items
}

let lastOutline = ''
let lastStats = ''

function sendMeta(): void {
  if (metaTimer) { clearTimeout(metaTimer); metaTimer = null }
  const text = currentText()
  const headings = outlineOf(text)
  const outlineKey = JSON.stringify(headings)
  if (outlineKey !== lastOutline) {
    lastOutline = outlineKey
    notify('outlineChanged', { headings })
  }
  const { characters, tokens, paragraphs } = documentStats(text)
  const statsKey = `${characters}/${tokens}/${paragraphs}`
  if (statsKey !== lastStats) {
    lastStats = statsKey
    notify('statsChanged', { chars: characters, words: tokens, paragraphs })
  }
}

function scheduleMeta(): void {
  if (metaTimer) clearTimeout(metaTimer)
  metaTimer = setTimeout(sendMeta, META_DELAY)
}

// --- loading, external changes ---

/** Replace both buffers without an undo entry and without counting as an edit. */
function writeBuffers(text: string, flushHistory: boolean): void {
  loadingProgrammatically = true
  try {
    if (session.mode === 'source') sourceEl().value = text
    if (flushHistory) {
      setMarkdown(text, true)
      const fresh = getEditorView()
      if (fresh) installIOSExtensions(fresh)
    } else {
      const view = getEditorView()
      const change = view ? minimalChange(view.state.doc.toString(), text) : null
      if (view && change) {
        view.dispatch({ changes: change, annotations: Transaction.addToHistory.of(false), scrollIntoView: false })
      }
    }
  } finally {
    loadingProgrammatically = false
  }
}

/**
 * Programmatic load: replaces the buffer and the undo stack, never marks dirty.
 * `announce` = false lets boot restore the saved baseline before the host hears
 * anything, so the first dirtyChanged it gets is already the true state.
 */
function loadDocument(docId: string, fileName: string, text: string, revision: number, announce = true): void {
  const sameDoc = docId === session.docId
  session.docId = docId
  session.fileName = fileName
  session.conflictPaused = false
  setPageIdentity(session.docId, session.pageGeneration)
  if (sameDoc && text === currentText()) {
    // "Keep mine" after a conflict comes back as a load of the same text: only the
    // revision moves. Do not throw away the undo stack for nothing.
    markSaved(text, revision)
  } else {
    writeBuffers(text, true)
    markSaved(text, revision)
  }
  session.dirty = computeDirty()
  session.seq += 1
  if (announce) {
    sendDraft()
    sendMeta()
  }
}

/** The smallest single replacement that turns `a` into `b`. */
function minimalChange(a: string, b: string): { from: number; to: number; insert: string } | null {
  if (a === b) return null
  let start = 0
  const max = Math.min(a.length, b.length)
  while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) { endA--; endB-- }
  return { from: start, to: endA, insert: b.slice(start, endB) }
}

type Receipt = Record<string, unknown> & { applied: boolean }

function applied(): Receipt {
  return { ...identity(), revision: session.revision, seq: session.seq, applied: true }
}

/** A refusal carries the draft as it is now, so the host can snapshot it. */
function refused(reason: string): Receipt {
  return { ...captureDraft(), revision: session.revision, applied: false, reason }
}

/** pageGeneration (when both sides have one) must match; docId too unless allowed to change. */
function identityRefusal(payload: Record<string, unknown>, allowDocChange: boolean): string | null {
  const generation = payload.pageGeneration
  if (typeof generation === 'number' && session.pageGeneration !== null && generation !== session.pageGeneration) {
    return 'stale pageGeneration'
  }
  const docId = payload.docId
  if (!allowDocChange && typeof docId === 'string' && session.docId && docId !== session.docId) return 'stale docId'
  return null
}

/**
 * expectedSeq is the host's view of the buffer. If the user typed since and the
 * buffer is dirty, replacing it would drop those keystrokes: refuse and hand back
 * the newer draft. A clean buffer equals the saved text, so replacing it is safe.
 */
function seqRefusal(payload: Record<string, unknown>): string | null {
  const expected = payload.expectedSeq
  if (typeof expected !== 'number' || expected === session.seq) return null
  return computeDirty() ? 'newer edits since expectedSeq' : null
}

function applyLoad(payload: Record<string, unknown>): Receipt {
  const reason = identityRefusal(payload, true) ?? seqRefusal(payload)
  if (reason) return refused(reason)
  const docId = String(payload.docId ?? session.docId)
  const revision = typeof payload.revision === 'number' ? payload.revision : session.revision
  if (payload.preserveDraft === true && docId === session.docId) {
    // The disk now holds payload.text: take it as the saved baseline, keep the
    // buffer and its undo stack, and let autosave carry the newer edits.
    markSaved(String(payload.text ?? ''), revision)
    session.conflictPaused = false
    session.dirty = computeDirty()
    session.seq += 1
    sendDraft()
  } else {
    loadDocument(docId, String(payload.fileName ?? session.fileName), String(payload.text ?? ''), revision)
  }
  // A load is a decision taken (conflict resolved, document replaced): editing resumes.
  if (session.frozen) setFrozen(false)
  if (session.dirty) scheduleAutosave()
  return applied()
}

function applyExternalChange(payload: Record<string, unknown>): Receipt {
  const reason = identityRefusal(payload, false) ?? seqRefusal(payload)
  if (reason) return refused(reason)
  const text = String(payload.text ?? '')
  const revision = typeof payload.revision === 'number' ? payload.revision : session.revision
  if (computeDirty()) {
    // Not ours to overwrite: the user typed after the host last looked. Hand the host
    // the draft (captured atomically on this thread) so it can snapshot and raise
    // the conflict instead.
    session.conflictPaused = true
    if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null }
    return refused('dirty')
  }
  if (session.mode === 'source') {
    const ta = sourceEl()
    const change = minimalChange(ta.value, text)
    if (change) {
      const { selectionStart, selectionEnd, scrollTop } = ta
      const map = (pos: number) => pos <= change.from ? pos : pos >= change.to ? pos + change.insert.length - (change.to - change.from) : change.from + change.insert.length
      ta.value = text
      ta.setSelectionRange(map(selectionStart), map(selectionEnd))
      ta.scrollTop = scrollTop
    }
    // Keep the CodeMirror buffer in step, off the undo stack like the rendered path.
    const view = getEditorView()
    const cmChange = view ? minimalChange(view.state.doc.toString(), text) : null
    if (view && cmChange) {
      loadingProgrammatically = true
      try {
        view.dispatch({ changes: cmChange, annotations: Transaction.addToHistory.of(false), scrollIntoView: false })
      } finally {
        loadingProgrammatically = false
      }
    }
  } else {
    const view = getEditorView()
    if (view) {
      const change = minimalChange(view.state.doc.toString(), text)
      if (change) {
        const scroller = view.scrollDOM
        const top = scroller.scrollTop
        loadingProgrammatically = true
        try {
          // Not on the undo stack: undo must not resurrect what another app replaced.
          view.dispatch({ changes: change, annotations: Transaction.addToHistory.of(false), scrollIntoView: false })
        } finally {
          loadingProgrammatically = false
        }
        scroller.scrollTop = top
      }
    }
  }
  markSaved(text, revision)
  session.dirty = computeDirty()
  session.seq += 1
  sendDraft()
  sendMeta()
  return applied()
}

// --- appearance ---

function applyAppearance(theme: unknown, fontSize: unknown): void {
  const name = typeof theme === 'string' && THEMES.has(theme) ? theme : null
  if (name) {
    try {
      applyTheme(name)
    } catch {
      // applyTheme persists to localStorage last; a refused write must not undo the switch.
    }
  }
  if (typeof fontSize === 'number' && fontSize >= 12 && fontSize <= 40) {
    document.body.classList.add('has-custom-font-size')
    document.body.style.setProperty('--editor-font-size', `${fontSize}px`)
  }
  // The theme class is on <body> now: the first-frame pin has done its job.
  document.getElementById('colamd-boot-paper')?.remove()
  document.documentElement.style.backgroundColor = ''
  remeasureEditor()
}

// --- modes ---

function editorHasFocus(): boolean {
  const active = document.activeElement
  if (!active) return false
  if (active === sourceEl()) return true
  return Boolean(getEditorView()?.contentDOM.contains(active))
}

function lineHeightOf(ta: HTMLTextAreaElement): number {
  return Number.parseFloat(getComputedStyle(ta).lineHeight) || 28
}

/** Scroll the textarea so `offset` sits about a third of the way down. */
function revealInTextarea(ta: HTMLTextAreaElement, offset: number): void {
  const lineIndex = ta.value.slice(0, offset).split('\n').length - 1
  ta.scrollTop = Math.max(0, lineIndex * lineHeightOf(ta) - ta.clientHeight / 3)
}

let switchingMode: Promise<void> | null = null

/**
 * Exactly one surface on screen (desktop enterSourceMode / exitSourceMode): the
 * rendered view is hidden while the textarea shows, and the other way round. The
 * selection travels with the switch, and so does the focus (and with it the
 * keyboard) when the user was typing. An open composition commits first.
 */
async function setMode(mode: 'preview' | 'source'): Promise<void> {
  while (switchingMode) await switchingMode
  if (mode === session.mode || session.frozen) return
  const run = (async () => {
    const hadFocus = editorHasFocus()
    if (!(await commitComposition())) {
      logError('mode switch skipped: composition still open')
      return
    }
    const ta = sourceEl()
    const view = getEditorView()
    if (mode === 'source') {
      const main = view?.state.selection.main
      ta.value = getMarkdown()
      session.mode = 'source'
      editorEl().classList.add('hidden')
      ta.classList.add('visible')
      document.body.classList.add('ios-source-mode')
      const anchor = main ? Math.min(main.anchor, ta.value.length) : 0
      const head = main ? Math.min(main.head, ta.value.length) : 0
      ta.setSelectionRange(Math.min(anchor, head), Math.max(anchor, head), head < anchor ? 'backward' : 'forward')
      if (hadFocus) ta.focus({ preventScroll: true })
      revealInTextarea(ta, head)
    } else {
      const { selectionStart, selectionEnd, selectionDirection, value } = ta
      session.mode = 'preview'
      ta.classList.remove('visible')
      editorEl().classList.remove('hidden')
      document.body.classList.remove('ios-source-mode')
      if (view) {
        // Source edits are real edits: apply them as one change, keep the undo stack.
        const change = minimalChange(view.state.doc.toString(), value)
        loadingProgrammatically = true
        try {
          if (change) view.dispatch({ changes: change, userEvent: 'input' })
        } finally {
          loadingProgrammatically = false
        }
        remeasureEditor()
        const backward = selectionDirection === 'backward'
        const length = view.state.doc.length
        const from = Math.min(selectionStart, length)
        const to = Math.min(selectionEnd, length)
        const head = backward ? from : to
        view.dispatch({
          selection: EditorSelection.range(backward ? to : from, head),
          effects: EditorView.scrollIntoView(head, { y: 'center' }),
        })
        if (hadFocus) view.focus()
      }
      ta.blur()
    }
    session.dirty = computeDirty()
    sendDraft()
    sendMeta()
    syncLinkChip()
    scheduleSelectionContext()
  })()
  switchingMode = run
  try { await run } finally { if (switchingMode === run) switchingMode = null }
}

// --- search (driven by the native find bar) ---

const matchMark = Decoration.mark({ class: 'search-match' })
const currentMark = Decoration.mark({ class: 'search-match-current' })
const search = { query: '', index: -1 }

function runSearch(query: string, forward: boolean): { count: number; index: number } {
  const changed = query !== search.query
  search.query = query
  if (!query) { clearSearch(); return { count: 0, index: -1 } }

  if (session.mode === 'source') {
    const ta = sourceEl()
    const hay = ta.value.toLowerCase()
    const needle = query.toLowerCase()
    const hits: number[] = []
    for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + Math.max(1, needle.length))) hits.push(i)
    if (!hits.length) { search.index = -1; return { count: 0, index: -1 } }
    search.index = changed ? Math.max(0, hits.findIndex(pos => pos >= ta.selectionStart)) : (search.index + (forward ? 1 : -1) + hits.length) % hits.length
    const at = hits[search.index]
    ta.setSelectionRange(at, at + needle.length)
    const lineIndex = ta.value.slice(0, at).split('\n').length - 1
    const lineHeight = Number.parseFloat(getComputedStyle(ta).lineHeight) || 28
    ta.scrollTop = Math.max(0, lineIndex * lineHeight - ta.clientHeight / 3)
    return { count: hits.length, index: search.index }
  }

  const view = getEditorView()
  if (!view) return { count: 0, index: -1 }
  const matches = findTextMatches(view.state, query)
  if (!matches.length) {
    search.index = -1
    view.dispatch({ effects: setSearchHighlight.of(Decoration.none) })
    return { count: 0, index: -1 }
  }
  if (changed || search.index < 0 || search.index >= matches.length) {
    const head = view.state.selection.main.from
    const next = matches.findIndex(m => m.from >= head)
    search.index = next < 0 ? 0 : next
  } else {
    search.index = (search.index + (forward ? 1 : -1) + matches.length) % matches.length
  }
  const current = matches[search.index]
  const decorations = Decoration.set(matches.map((m, i) => (i === search.index ? currentMark : matchMark).range(m.from, m.to)), true)
  view.dispatch({
    effects: [
      setSearchHighlight.of(decorations),
      EditorView.scrollIntoView(current.from, { y: 'center' }),
    ],
  })
  return { count: matches.length, index: search.index }
}

function clearSearch(): void {
  search.query = ''
  search.index = -1
  getEditorView()?.dispatch({ effects: setSearchHighlight.of(Decoration.none) })
}

// --- keyboard inset ---

/**
 * The caret's top inside the textarea's content, wrapped lines included: a hidden
 * mirror with the same box and font lays out the text up to the caret. Counting
 * newlines alone puts the caret paragraphs off in long wrapped paragraphs.
 */
let mirror: HTMLDivElement | null = null
function caretTopInTextarea(ta: HTMLTextAreaElement, offset: number): number {
  if (!mirror) {
    mirror = document.createElement('div')
    mirror.setAttribute('aria-hidden', 'true')
    document.body.appendChild(mirror)
  }
  const style = getComputedStyle(ta)
  const copied = ['boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth',
    'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle',
    'letterSpacing', 'lineHeight', 'tabSize', 'textIndent', 'wordSpacing'] as const
  for (const key of copied) (mirror.style as unknown as Record<string, string>)[key] = style[key]
  Object.assign(mirror.style, {
    position: 'absolute', visibility: 'hidden', top: '0', left: '-9999px', whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word', height: 'auto', overflow: 'hidden',
  })
  mirror.style.width = `${ta.clientWidth}px`
  mirror.textContent = ta.value.slice(0, offset)
  const marker = document.createElement('span')
  marker.textContent = '​'
  mirror.appendChild(marker)
  return marker.offsetTop
}

function setKeyboardInset(height: number): void {
  const px = Math.max(0, Math.round(height))
  document.documentElement.style.setProperty('--ios-kb-inset', `${px}px`)
  document.body.classList.toggle('ios-keyboard-up', px > 0)
  requestAnimationFrame(() => syncLinkChip())
  if (px <= 0) return
  // Wait for the region to take its new height, then bring the caret back above the keyboard.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (session.mode === 'source') {
      const ta = sourceEl()
      if (document.activeElement !== ta) return
      const lineHeight = lineHeightOf(ta)
      const caretTop = caretTopInTextarea(ta, ta.selectionEnd)
      const visibleBottom = ta.scrollTop + ta.clientHeight - lineHeight * 2
      if (caretTop + lineHeight > visibleBottom) ta.scrollTop = caretTop - ta.clientHeight + lineHeight * 3
      else if (caretTop < ta.scrollTop) ta.scrollTop = Math.max(0, caretTop - lineHeight)
      return
    }
    const view = getEditorView()
    if (!view || !view.hasFocus) return
    view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: 'nearest', yMargin: 28 }) })
  }))
}

// --- remote images (off until the user allows them for this document) ---

/**
 * The page loads remote images only from the opt-in entry (index-remote.html, whose
 * CSP admits https images). The default entry blocks them twice: this resolver
 * hands the preview an inert URL, so the image falls back to its Markdown source,
 * and the CSP refuses any https image that raw HTML might still carry.
 */
const remoteImagesAllowed = /index-remote\.html$/.test(location.pathname)

// --- Swift → JS ---

function captureDraft(): { docId: string; pageGeneration: number | null; text: string; dirty: boolean; seq: number } {
  session.dirty = computeDirty()
  return { ...identity(), text: currentText(), dirty: session.dirty, seq: session.seq }
}

/** prepareToLeave: one call commits the composition, freezes, and hands back the final text. */
async function prepareToLeave(): Promise<Record<string, unknown>> {
  if (!(await commitComposition())) throw new Error('composition could not be committed; try again')
  setFrozen(true)
  if (draftTimer) { clearTimeout(draftTimer); draftTimer = null }
  const draft = captureDraft()
  sendDraft()
  return { ...draft, revision: session.revision }
}

/** resumeEditing: thaw; optionally take a new saved baseline (revision / savedText). Keeps the buffer. */
function resumeEditing(payload: Record<string, unknown>): Record<string, unknown> {
  const reason = identityRefusal(payload, false)
  if (reason) throw new Error(`resumeEditing: ${reason}`)
  if (typeof payload.savedText === 'string') {
    markSaved(payload.savedText, typeof payload.revision === 'number' ? payload.revision : session.revision)
    // A new baseline is a decided conflict: autosave may carry on.
    session.conflictPaused = false
  } else if (typeof payload.revision === 'number') {
    session.revision = payload.revision
  }
  setFrozen(false)
  session.dirty = computeDirty()
  session.seq += 1
  sendDraft()
  if (session.dirty) scheduleAutosave()
  return { ...identity(), seq: session.seq, dirty: session.dirty, revision: session.revision }
}

function runCommand(id: unknown, payload: Record<string, unknown>): unknown {
  switch (id) {
    case 'captureDraft':
      return captureDraft()
    case 'flushSave':
      return flushSave()
    case 'prepareToLeave': {
      const reason = identityRefusal(payload, false)
      if (reason) throw new Error(`prepareToLeave: ${reason}`)
      return prepareToLeave()
    }
    case 'resumeEditing':
      return resumeEditing(payload)
    case 'jumpToLine': {
      const line = Number(payload.line)
      if (!Number.isInteger(line)) return null
      if (session.mode === 'source') {
        const ta = sourceEl()
        const lines = ta.value.split('\n')
        const offset = lines.slice(0, line).reduce((sum, l) => sum + l.length + 1, 0)
        ta.focus({ preventScroll: true })
        ta.setSelectionRange(offset, offset)
        ta.scrollTop = Math.max(0, caretTopInTextarea(ta, offset) - lineHeightOf(ta))
      } else {
        jumpToLine(line)
      }
      return null
    }
    case 'hideKeyboard':
      finishEditorComposition()
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      return null
    case 'focus':
      if (session.frozen) return null
      if (session.mode === 'source') sourceEl().focus({ preventScroll: true })
      else getEditorView()?.focus()
      return null
  }
  if (id === 'linkContext') return linkContext()
  if (id === 'selectionContext') return selectionContext()
  if (!isMobileCommand(id) || session.frozen) return null
  if (id === 'codeBlock' && session.mode === 'preview') {
    // Inside a code block the key reads 「跳出代码块」: it leaves instead of nesting.
    const view = getEditorView()
    const fence = view ? fenceAt(view.state, view.state.selection.main.head) : null
    if (view && fence) {
      const spec = exitFenceSpec(view.state, fence, true)
      if (spec) {
        view.dispatch(spec)
        if (!view.hasFocus) view.focus()
      }
      return null
    }
  }
  const target = session.mode === 'source' ? textareaTarget(sourceEl()) : (() => {
    const view = getEditorView()
    return view ? cmTarget(view) : null
  })()
  if (!target) return null
  runMobileCommand(target, id, payload)
  return null
}

/**
 * What the link sheet starts from: the selection (or the link the caret is in,
 * whole), its label and destination, and the range insertLink will replace.
 */
function linkContext(): Record<string, unknown> {
  let link: LinkSpan | null = null
  let from = 0
  let to = 0
  let text = ''
  if (session.mode === 'source') {
    const ta = sourceEl()
    from = ta.selectionStart
    to = ta.selectionEnd
    text = ta.value
    link = from === to ? linkInText(text, from) : null
  } else {
    const view = getEditorView()
    if (!view) return { from: 0, to: 0, text: '', url: '' }
    const main = view.state.selection.main
    from = main.from
    to = main.to
    text = view.state.doc.toString()
    link = linkAt(view.state, main.head)
  }
  if (link) return { from: link.from, to: link.to, text: link.label, url: link.href, editing: true }
  const selected = text.slice(from, to)
  if (/^(?:https?:\/\/|mailto:)\S+$/i.test(selected.trim())) return { from, to, text: '', url: selected.trim(), editing: false }
  return { from, to, text: selected.replace(/\n+/g, ' '), url: '', editing: false }
}

function selectionContext(): SelectionContext {
  if (session.mode === 'source') {
    const ta = sourceEl()
    const lineFrom = ta.value.lastIndexOf('\n', ta.selectionStart - 1) + 1
    let lineTo = ta.value.indexOf('\n', ta.selectionStart)
    if (lineTo < 0) lineTo = ta.value.length
    return {
      heading: headingLevelOf(ta.value.slice(lineFrom, lineTo)),
      code: false,
      link: Boolean(linkInText(ta.value, ta.selectionStart)),
    }
  }
  const view = getEditorView()
  if (!view) return { heading: 0, code: false, link: false }
  const head = view.state.selection.main.head
  const code = Boolean(fenceAt(view.state, head))
  return {
    heading: code ? 0 : headingLevelOf(view.state.doc.lineAt(head).text),
    code,
    link: Boolean(linkAt(view.state, head)),
  }
}

let lastContext = ''
let contextTimer: ReturnType<typeof setTimeout> | null = null
function scheduleSelectionContext(): void {
  if (contextTimer) return
  contextTimer = setTimeout(() => {
    contextTimer = null
    const context = selectionContext()
    const key = contextKey(context)
    if (key === lastContext) return
    lastContext = key
    notify('selectionChanged', { ...identity(), ...context })
  }, 60)
}

let linkChip: LinkChip | null = null
function syncLinkChip(): void {
  const view = getEditorView()
  if (!linkChip || !view) return
  if (session.mode !== 'preview' || session.frozen) { linkChip.hide(); return }
  const main = view.state.selection.main
  linkChip.sync(view, main.empty ? linkAt(view.state, main.head) : null)
}

function openLink(href: string): void {
  notify('openLink', { ...identity(), href })
}

function dispatch(event: DispatchEvent, payload: Record<string, unknown>): unknown {
  switch (event) {
    case 'load-document':
      return afterComposition(() => applyLoad(payload))
    case 'external-change':
      return afterComposition(() => applyExternalChange(payload))
    case 'external-conflict':
      session.conflictPaused = true
      if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null }
      return captureDraft()
    case 'appearance-changed':
      applyAppearance(payload.theme, payload.fontSize)
      return null
    case 'set-mode':
      if (payload.mode !== 'preview' && payload.mode !== 'source') return { mode: session.mode }
      return setMode(payload.mode).then(() => ({ mode: session.mode }))
    case 'mobile-command':
      // Arguments may sit next to `id` (store: resumeEditing, pageGeneration) or in `payload` (UI).
      return runCommand(payload.id, { ...payload, ...((payload.payload as Record<string, unknown>) ?? {}) })
    case 'search':
      return runSearch(String(payload.query ?? ''), payload.forward !== false)
    case 'search-close':
      clearSearch()
      return null
    case 'keyboard-inset':
      setKeyboardInset(Number(payload.height ?? 0))
      return null
  }
  throw new Error(`unknown event ${String(event)}`)
}

// --- iOS editing rules on top of the shared core ---

/**
 * Block edges (code fences, quotes, headings) and the selection facts the native
 * keyboard bar shows. A load with a fresh undo stack builds a new EditorState from
 * the core's own extension list (core.ts setText), which drops anything appended:
 * writeBuffers puts them back after every such load.
 */
const iosInstalled = StateField.define<boolean>({ create: () => true, update: (value) => value })

function installIOSExtensions(view: EditorView): void {
  // Idempotent: a load that changed nothing keeps the state, and the rules with it.
  if (view.state.field(iosInstalled, false)) return
  view.dispatch({
    effects: StateEffect.appendConfig.of([
      iosInstalled,
      iosBlockEdges(),
      EditorView.updateListener.of((update) => {
        if (!onSelectionUpdate(update)) return
        scheduleSelectionContext()
        syncLinkChip()
      }),
    ]),
  })
}

// --- boot ---

/** colamd-file://<docId lowercased>/<each segment encoded>: the host checks the path. */
function resolveImage(src: string): string | null {
  if (/^(?:https?:)?\/\//i.test(src)) return remoteImagesAllowed && !/^http:/i.test(src) ? null : 'colamd-blocked:remote-image'
  if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src)) return null
  if (!session.docId) return null
  const clean = src.replace(/\\/g, '/').replace(/^\.\//, '').split(/[?#]/)[0]
  const path = clean.split('/').filter(Boolean).map((segment) => {
    try { return encodeURIComponent(decodeURIComponent(segment)) } catch { return encodeURIComponent(segment) }
  }).join('/')
  return `colamd-file://${session.docId.toLowerCase()}/${path}`
}

let lastFocused = false
let focusTimer: ReturnType<typeof setTimeout> | null = null
/** Tells the host whether the canvas holds the caret (the keyboard bar shows only then). */
function reportFocus(): void {
  if (focusTimer) clearTimeout(focusTimer)
  // focusout → focusin while switching modes would flicker the bar: settle first.
  focusTimer = setTimeout(() => {
    focusTimer = null
    const focused = editorHasFocus()
    if (focused === lastFocused) return
    lastFocused = focused
    notify('focusChanged', { ...identity(), focused })
  }, 30)
}

async function boot(): Promise<void> {
  if (window.matchMedia?.('(pointer: coarse)').matches) document.documentElement.classList.add('ios-touch')
  if (!hasNativeHost()) document.documentElement.classList.add('ios-mock-host')

  installDispatch(dispatch)
  setImageUrlResolver((src) => resolveImage(src))
  onThemeChange(remeasureEditor)

  const early = window.__COLAMD_BOOTSTRAP__ ?? {}
  applyAppearance(early.theme, early.fontSize)

  await createEditor('editor', undefined, () => {
    if (loadingProgrammatically || session.mode === 'source') return
    onUserEdit()
  })

  // Smart punctuation would turn `--` into an em dash and straight quotes into
  // curly ones: that breaks frontmatter, table rules and code fences. The host
  // switches the traits off too; these attributes are the web half.
  const view = getEditorView()
  const content = view?.contentDOM
  if (content) {
    content.setAttribute('autocorrect', 'off')
    content.setAttribute('autocapitalize', 'off')
    content.setAttribute('spellcheck', 'false')
    // The system undo (iPad shortcut bar, ⌘Z, shake) arrives as beforeinput
    // historyUndo / historyRedo: route it to the editor's own history.
    content.addEventListener('beforeinput', (event) => {
      if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return
      event.preventDefault()
      const live = getEditorView()
      if (live && !session.frozen) runMobileCommand(cmTarget(live), event.inputType === 'historyUndo' ? 'undo' : 'redo')
    })
  }

  if (view) {
    installIOSExtensions(view)
    linkChip = new LinkChip(openLink)
    // Headless self-test only (no native host): lets the test place a caret the way a tap does.
    if (!hasNativeHost()) (window as unknown as { __colamdIOSView?: EditorView }).__colamdIOSView = view
    view.scrollDOM.addEventListener('scroll', () => syncLinkChip(), { passive: true })
    // Editing = the caret is in the page AND the keyboard is up. WebKit can keep DOM
    // focus after the keyboard is put away; a tap on a link then must open it, not edit.
    const keyboardUp = (): boolean => !hasNativeHost() || document.body.classList.contains('ios-keyboard-up')
    installTapToOpen(view.contentDOM, () => (editorHasFocus() && keyboardUp()) || session.frozen, openLink)
  }

  sourceEl().addEventListener('input', () => {
    if (session.mode === 'source' && !loadingProgrammatically) onUserEdit()
  })
  // Source mode follows the rendered view's Enter rules (ios-blocks.ts): the empty
  // last line of a code block leaves it, a span's closing mark is never split.
  // beforeinput carries every Enter in a textarea, the Chinese keyboard's 换行 too.
  sourceEl().addEventListener('beforeinput', (event) => {
    if (event.inputType !== 'insertParagraph' && event.inputType !== 'insertLineBreak') return
    if (event.isComposing || isComposing() || session.frozen || session.mode !== 'source') return
    const ta = sourceEl()
    const plan = planSourceEnter(ta.value, ta.selectionStart, ta.selectionEnd)
    if (!plan) return
    event.preventDefault()
    textareaTarget(ta).edit(plan.from, plan.to, plan.insert, plan.caret, plan.caret)
  })
  sourceEl().addEventListener('select', () => scheduleSelectionContext())
  sourceEl().addEventListener('keyup', () => scheduleSelectionContext())
  document.addEventListener('focusin', reportFocus, true)
  document.addEventListener('focusout', reportFocus, true)

  let boot: Bootstrap | null = null
  try {
    boot = await invoke<Bootstrap>('getBootstrap')
  } catch (error) {
    logError(`getBootstrap failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (boot) {
    if (typeof boot.pageGeneration === 'number') session.pageGeneration = boot.pageGeneration
    else logError('getBootstrap: no pageGeneration; saving stays off for this page')
    if (typeof boot.seq === 'number' && boot.seq > session.seq) session.seq = boot.seq
    applyAppearance(boot.theme, boot.fontSize)
    // Baseline first, announcement second: the host's first dirtyChanged from this
    // page must already be the true state, never "clean" followed by "dirty".
    loadDocument(boot.docId, boot.fileName, boot.text ?? '', boot.revision ?? 0, false)
    if (typeof boot.savedText === 'string' && boot.savedText !== boot.text) {
      // The page was rebuilt (WebContent process killed, folder granted) over an
      // unsaved draft: the disk still holds savedText, so the draft is dirty again.
      markSaved(boot.savedText, boot.revision ?? 0)
      session.dirty = computeDirty()
    }
    if (boot.hasExternalConflict) session.conflictPaused = true
    sendDraft()
    sendMeta()
    if (session.dirty) scheduleAutosave()
  }

  // Leaving the app or the page: write what is there, now.
  // 若拼音仍在组字（候选词未确认），绝不强行上屏写进原件，只把当前草稿交给原生写入 Recovered/ 恢复稿。
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return
    if (isComposing()) {
      sendDraft()
      return
    }
    finishEditorComposition()
    if (composing) compositionEnded()
    sendDraft()
    if (!session.frozen) void saveNow()
  })
  window.addEventListener('error', (event) => logError(`${event.message} @${event.filename}:${event.lineno}`))
  window.addEventListener('unhandledrejection', (event) => logError(`unhandled: ${String(event.reason)}`))

  notify('rendererReady', { ...identity() })
}

void boot()
